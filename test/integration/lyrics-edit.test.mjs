/**
 * Editing lyrics (POST / DELETE /api/v1/lyrics, src/api/lyrics.js): plain and
 * synced text, removing them, going back to the file's own, surviving the
 * cache sweeps and a rescan of the file, and who may do it.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';

const ADMIN = { username: 'admin', password: 'pw-admin-1' };
const READER = { username: 'reader', password: 'pw-reader-1' };
const SONG = 'edit/song.mp3';
const ORIGINAL = '[00:01.00]From the file\n[00:02.00]Second line\n';

let server;
let lib;
let token;
let readerToken;

const call = async (method, p, body, t = token) => {
  const r = await fetch(`${server.baseUrl}${p}`, {
    method, headers: { 'Content-Type': 'application/json', 'x-access-token': t }, body: body && JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const Q = `/api/v1/lyrics?path=${encodeURIComponent(SONG)}`;
const read = () => call('GET', Q);
const save = (text, t) => call('POST', '/api/v1/lyrics', { filepath: SONG, text }, t);
const meta = async () => (await call('POST', '/api/v1/db/metadata', { filepath: SONG })).body?.metadata;

function firstMp3(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const f = firstMp3(p); if (f) { return f; } } else if (e.name.toLowerCase().endsWith('.mp3')) { return p; }
  }
  return null;
}

async function until(fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) { return v; }
    await new Promise((r) => setTimeout(r, 250));
  }
}

before(async () => {
  lib = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-lyrics-'));
  const { ensureFixtures } = await import('../helpers/fixtures.mjs');
  fs.copyFileSync(firstMp3(await ensureFixtures()), path.join(lib, 'song.mp3'));
  fs.writeFileSync(path.join(lib, 'song.lrc'), ORIGINAL);
  server = await startServer({
    dlnaMode: 'disabled',
    extraFolders: { edit: lib },
    users: [{ ...ADMIN, admin: true, vpaths: ['testlib', 'edit'] }, { ...READER, vpaths: ['testlib'] }],
  });
  token = (await call('POST', '/api/v1/auth/login', ADMIN, '')).body.token;
  readerToken = (await call('POST', '/api/v1/auth/login', READER, '')).body.token;
  assert.ok(await until(async () => (await read()).status === 200), 'the .lrc was scanned');
});
after(async () => {
  if (server) { await server.stop(); }
  fs.rmSync(lib, { recursive: true, force: true });
});

describe('lyrics editing', () => {
  test('plain text replaces the synced lyrics', async () => {
    assert.equal((await call('GET', '/api/v1/ping')).body.lyricsEdit, true);
    const r = await save('Hello\r\nxylophonic words');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const now = (await read()).body;
    assert.deepEqual(now, r.body);
    assert.equal(now.syncedLyrics.lyrics.length, 0);
    assert.equal(now.lyrics.lyrics[0].data, 'Hello\nxylophonic words');
    assert.equal(now.lyrics.lyrics[0].source, 'user');
    const m = await meta();
    assert.equal(m['has-lyrics'], true);
    assert.equal(m['has-synced-lyrics'], false);
  });

  test('text with times is stored as synced', async () => {
    await save('[ar:Someone]\n[00:12.50]First\n[00:15.00]Next');
    const now = (await read()).body;
    assert.equal(now.lyrics.lyrics.length, 0);
    assert.match(now.syncedLyrics.lyrics[0].data, /\[00:12\.50\]First/);
    // A section heading in brackets is not a time.
    await save('[Chorus]\nLa la');
    assert.equal((await read()).body.syncedLyrics.lyrics.length, 0);
  });

  test('an edit survives a changed file and a rescan', async () => {
    await save('[00:12.50]Mine');
    const lrc = path.join(lib, 'song.lrc');
    fs.writeFileSync(lrc, '[00:01.00]Changed on disk\n');
    fs.utimesSync(lrc, new Date(), new Date(Date.now() + 5000));
    assert.equal((await call('POST', '/api/v1/admin/db/scan/force-rescan', {})).status, 200);
    await until(async () => (await call('GET', '/api/v1/scan/status')).body?.queue?.scanning === false);
    await new Promise((r) => setTimeout(r, 500));
    assert.match((await read()).body.syncedLyrics.lyrics[0].data, /Mine/);
  });

  test('an empty text removes them, DELETE brings the file\'s own back', async () => {
    await save('  \n ');
    const none = await read();
    assert.equal(none.status, 404);
    assert.equal(none.body.source, 'user');
    assert.equal((await meta())['has-lyrics'], false);
    fs.writeFileSync(path.join(lib, 'song.lrc'), ORIGINAL);
    const r = await call('DELETE', Q);
    assert.equal(r.status, 200);
    assert.equal(r.body.syncedLyrics.lyrics[0].data, ORIGINAL);
    assert.equal(r.body.syncedLyrics.lyrics[0].source, 'sidecar');
    assert.equal((await call('DELETE', Q)).status, 200, 'nothing to undo is fine');
  });

  test('the file and its sidecar are left alone', async () => {
    const before = fs.readFileSync(path.join(lib, 'song.mp3'));
    await save('Other words');
    assert.ok(before.equals(fs.readFileSync(path.join(lib, 'song.mp3'))));
    assert.equal(fs.readFileSync(path.join(lib, 'song.lrc'), 'utf8'), ORIGINAL);
  });

  test('bad requests and other people\'s libraries', async () => {
    assert.equal((await call('POST', '/api/v1/lyrics', { filepath: 'edit/none.mp3', text: 'x' })).status, 404);
    assert.ok([400, 403].includes((await call('POST', '/api/v1/lyrics', { filepath: SONG })).status));
    assert.equal((await save('x', readerToken)).status, 404);
    assert.equal((await call('DELETE', Q, undefined, readerToken)).status, 404);
  });

  test('a user without the file-modify right may not', async () => {
    const off = await call('POST', '/api/v1/admin/users/access', { username: 'reader', admin: false, allowUpload: true, allowMkdir: true, allowFileModify: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await call('GET', '/api/v1/ping', undefined, readerToken)).body.lyricsEdit, false);
    assert.equal((await save('x', readerToken)).status, 403);
  });
});
