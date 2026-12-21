/**
 * Share links (src/api/shared.js + the share branch of the auth wall):
 * making one with a name and an expiry, listing and revoking own links, and
 * what the link's token reaches — the playlist's files, their tags, the
 * zip — and what it is kept off.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../helpers/server.mjs';

const OWNER = { username: 'owner', password: 'pw-owner-1' };
const OTHER = { username: 'other', password: 'pw-other-1' };

let server;
let ownerJwt;
let otherJwt;
let inList;
let notInList;
let share;

const call = (method, p, jwt, body) => fetch(`${server.baseUrl}${p}`, {
  method,
  headers: { 'Content-Type': 'application/json', ...(jwt ? { 'x-access-token': jwt } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const json = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
const login = async (u) => (await json(await call('POST', '/api/v1/auth/login', null, u))).body.token;
const mediaPath = (fp) => `/media/${fp.split('/').map(encodeURIComponent).join('/')}`;

before(async () => {
  server = await startServer({ dlnaMode: 'disabled', users: [{ ...OWNER, admin: true }, { ...OTHER, admin: false }] });
  ownerJwt = await login(OWNER);
  otherJwt = await login(OTHER);
  const songs = (await json(await call('POST', '/api/v1/db/random-songs', ownerJwt, { limit: 2 }))).body.songs;
  assert.ok(songs.length >= 2, 'the fixture library has two tracks');
  [inList, notInList] = songs.map((s) => s.filepath);
  const made = await json(await call('POST', '/api/v1/share', ownerJwt, { playlist: [inList], time: 7, name: 'Road </script> trip' }));
  assert.equal(made.status, 200, JSON.stringify(made.body));
  share = made.body;
});

after(async () => { if (server) { await server.stop(); } });

describe('share links', () => {
  test('carry a name and an expiry', () => {
    assert.equal(share.name, 'Road </script> trip');
    assert.ok(share.expires > Date.now() / 1000 + 6 * 86400);
  });

  test('the page embeds the playlist without breaking out of its script tag', async () => {
    const r = await fetch(`${server.baseUrl}/shared/${share.playlistId}`);
    assert.equal(r.status, 200);
    const page = await r.text();
    assert.ok(!page.includes('Road </script>'));
    assert.ok(page.includes('Road \\u003c/script> trip'));
  });

  test('the token plays and saves the playlist\'s files', async () => {
    assert.equal((await call('GET', `${mediaPath(inList)}?token=${share.token}`)).status, 200);
    const zip = await call('GET', `/api/v1/download/shared?token=${share.token}`);
    assert.equal(zip.status, 200);
    await zip.arrayBuffer();
    const meta = await json(await call('POST', '/api/v1/db/metadata/batch', share.token, [inList]));
    assert.equal(meta.status, 200);
    assert.ok(meta.body[inList].metadata);
    // Lyrics: allowed for the playlist's files (a 404 is "none on file").
    assert.notEqual((await call('GET', `/api/v1/lyrics?path=${encodeURIComponent(inList)}`, share.token)).status, 401);
  });

  test('and nothing else', async () => {
    assert.equal((await call('GET', `${mediaPath(notInList)}?token=${share.token}`)).status, 401);
    assert.equal((await call('POST', '/api/v1/db/metadata', share.token, { filepath: notInList })).status, 401);
    assert.equal((await call('POST', '/api/v1/db/metadata/batch', share.token, [inList, notInList])).status, 401);
    assert.equal((await call('POST', '/api/v1/db/random-songs', share.token, { limit: 1 })).status, 401);
    assert.equal((await call('GET', `/api/v1/lyrics?path=${encodeURIComponent(notInList)}`, share.token)).status, 401);
    // Reading lyrics doesn't mean editing them, even of the playlist's own files.
    const lyrics = `/api/v1/lyrics?path=${encodeURIComponent(inList)}`;
    assert.equal((await call('POST', lyrics, share.token, { filepath: inList, text: 'x' })).status, 401);
    assert.equal((await call('DELETE', lyrics, share.token)).status, 401);
    assert.equal((await call('GET', '/api/v1/share', share.token)).status, 401);
  });

  test('a link never expiring has no expiry', async () => {
    const made = await json(await call('POST', '/api/v1/share', ownerJwt, { playlist: [inList] }));
    assert.equal(made.status, 200);
    assert.equal(made.body.expires, null);
  });

  test('listed to their maker only, and revoked by them', async () => {
    const mine = await json(await call('GET', '/api/v1/share', ownerJwt));
    assert.equal(mine.status, 200);
    const row = mine.body.shares.find((s) => s.playlistId === share.playlistId);
    assert.equal(row.name, 'Road </script> trip');
    assert.equal(row.trackCount, 1);
    assert.ok(!JSON.stringify(mine.body).includes(share.token));

    assert.deepEqual((await json(await call('GET', '/api/v1/share', otherJwt))).body.shares, []);
    assert.equal((await call('DELETE', `/api/v1/share/${share.playlistId}`, otherJwt)).status, 404);

    assert.equal((await call('DELETE', `/api/v1/share/${share.playlistId}`, ownerJwt)).status, 200);
    assert.equal((await call('GET', `${mediaPath(inList)}?token=${share.token}`)).status, 404);
    assert.equal((await fetch(`${server.baseUrl}/shared/${share.playlistId}`)).status, 404);
  });
});
