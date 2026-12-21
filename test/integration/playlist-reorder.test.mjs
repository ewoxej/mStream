/**
 * Changing a playlist's order (POST /api/v1/playlist/reorder): the entries
 * keep their ids (duplicates included), an outdated or foreign list of ids
 * is refused whole.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../helpers/server.mjs';

const OWNER = { username: 'owner', password: 'pw-owner-1' };
const OTHER = { username: 'other', password: 'pw-other-1' };
let server;
let owner;
let other;
let a;
let b;

const post = async (p, body, t) => {
  const r = await fetch(`${server.baseUrl}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { 'x-access-token': t } : {}) }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const load = async (t = owner) => (await post('/api/v1/playlist/load', { playlistname: 'mix' }, t)).body;
const reorder = (ids, t = owner) => post('/api/v1/playlist/reorder', { playlistname: 'mix', ids }, t);

before(async () => {
  server = await startServer({ dlnaMode: 'disabled', users: [{ ...OWNER, admin: true }, { ...OTHER, admin: false }] });
  owner = (await post('/api/v1/auth/login', OWNER)).body.token;
  other = (await post('/api/v1/auth/login', OTHER)).body.token;
  [a, b] = (await post('/api/v1/db/random-songs', { limit: 2 }, owner)).body.songs.map((s) => s.filepath);
  await post('/api/v1/playlist/save', { title: 'mix', songs: [a, b, a] }, owner);
});
after(async () => { if (server) { await server.stop(); } });

describe('playlist order', () => {
  test('is saved, entry by entry', async () => {
    const ids = (await load()).map((e) => e.id);
    const next = [ids[2], ids[0], ids[1]];
    assert.equal((await reorder(next)).status, 200);
    const now = await load();
    assert.deepEqual(now.map((e) => e.id), next);
    assert.deepEqual(now.map((e) => e.filepath), [a, a, b]);
  });

  test('a track added later goes last', async () => {
    await post('/api/v1/playlist/add-song', { playlist: 'mix', song: b }, owner);
    assert.equal((await load()).at(-1).filepath, b);
  });

  test('ids that are not the whole playlist change nothing', async () => {
    const ids = (await load()).map((e) => e.id);
    assert.equal((await reorder([...ids].reverse().slice(1))).status, 409);
    assert.equal((await reorder([...ids.slice(1), 999999])).status, 409);
    assert.ok((await reorder([ids[0], ids[0], ...ids.slice(2)])).status >= 400);
    assert.deepEqual((await load()).map((e) => e.id), ids);
  });

  test('another user\'s playlist is out of reach', async () => {
    const ids = (await load()).map((e) => e.id);
    assert.equal((await reorder([...ids].reverse(), other)).status, 404);
    // Nor through a playlist of the same name.
    await post('/api/v1/playlist/save', { title: 'mix', songs: [a, b, a, b] }, other);
    assert.equal((await reorder([...ids].reverse(), other)).status, 409);
    assert.deepEqual((await load()).map((e) => e.id), ids);
  });
});
