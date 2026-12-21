// Library reads, cached for the session. Screens call these; a scan or a
// playlist edit invalidates the relevant cache.
import { app, createStore } from './store.js';
import { server } from './util.js';
import { idbGet, idbSet, idbDelete } from './idb.js';
import { artistIndex, minorArtists, serverAlbumKey } from './artist-split.js';

const cache = new Map();
function cached(key, fn) {
  if (!cache.has(key)) {
    const p = fn().catch((err) => { cache.delete(key); throw err; });
    cache.set(key, p);
  }
  return cache.get(key);
}
export function invalidate(prefix) {
  [...cache.keys()].forEach((k) => { if (k.startsWith(prefix)) { cache.delete(k); } });
}

async function post(path, body) {
  const s = server();
  const res = await fetch(s.host + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-access-token': s.token },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) { const e = new Error(`${path} ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}

export const albums = () => cached('albums', async () => (await MSTREAMAPI.albums({})).albums || []);
export const artists = () => cached('artists', async () => (await MSTREAMAPI.artists({})).artists || []);
export const genres = () => cached('genres', async () => (await MSTREAMAPI.genres({})).genres || []);

export const albumSongs = (album, albumArtist) => cached(`album:${album}|${albumArtist}`, () => {
  const body = { album };
  if (albumArtist) { body.album_artist = albumArtist; }
  return MSTREAMAPI.albumSongs(body);
});
export const genreSongs = (genre) => cached(`genre:${genre}`, () => MSTREAMAPI.genreSongs({ genre }));

export const liked = () => cached('liked', () => MSTREAMAPI.getRated());
export const recentlyPlayed = (limit = 200) => cached(`recent:${limit}`, () => MSTREAMAPI.getRecentlyPlayed(limit));
export const recentlyAdded = (limit = 60) => cached(`added:${limit}`, () => MSTREAMAPI.getRecentlyAdded(limit));

// Every track, paged by the server (POST /api/v1/db/songs, ≤ 1000 a page):
// the first page says how many, the rest come four at a time.
export const songsPage = (opts) => post('api/v1/db/songs', opts);
const PAGE = 1000;
async function fetchAllSongs() {
  const first = await songsPage({ sort: 'title', dir: 'asc', offset: 0, limit: PAGE });
  const offsets = [];
  for (let o = first.songs.length; first.songs.length && o < first.total; o += PAGE) { offsets.push(o); }
  const pages = [];
  for (let i = 0; i < offsets.length; i += 4) {
    pages.push(...await Promise.all(offsets.slice(i, i + 4).map((offset) => songsPage({ sort: 'title', dir: 'asc', offset, limit: PAGE }))));
  }
  return [first, ...pages].flatMap((p) => p.songs);
}

// The library's revision (the sync manifest's: count, last id, last change,
// art): the same as `known` → 304, nothing sent.
async function libraryRevision(known) {
  const s = server();
  const res = await fetch(s.host + 'api/v1/sync/manifest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-access-token': s.token, ...(known ? { 'If-None-Match': `"${known}"` } : {}) },
    body: JSON.stringify({ limit: 1 }),
  });
  if (res.status === 304) { return known; }
  if (!res.ok) { throw new Error(`revision ${res.status}`); }
  return (await res.json()).revision;
}

// The list is kept in IndexedDB, per server and account: shown at once on
// the next visit, then checked against the library's revision and fetched
// again only when the library changed (`songsState.rev` tells the screen).
export const songsState = createStore({ rev: 0, refreshing: false });
function songsKey() {
  const s = server();
  let user = '';
  try { user = JSON.parse(atob(s.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).username || ''; } catch (_) { /* no login */ }
  // v2: tracks carry their album artist tag (artist-split.js); lists kept before it are fetched again.
  return `songs|v2|${s.host || location.origin}|${user}`;
}

async function revalidateSongs(key, known) {
  songsState.set({ refreshing: true });
  try {
    const revision = await libraryRevision(known);
    if (revision === known) { return; }
    const songs = await fetchAllSongs();
    await idbSet(key, { revision, songs, savedAt: Date.now() });
    cache.set('songs:all', Promise.resolve(songs));
    songsState.set({ rev: songsState.get().rev + 1 });
  } catch (_) {
    // Offline or the server's busy: the kept list stays.
  } finally {
    songsState.set({ refreshing: false });
  }
}

/** Drops the kept track list of this account (log out). */
export const forgetKept = () => idbDelete(songsKey());

export const allSongs = () => cached('songs:all', async () => {
  const key = songsKey();
  const kept = await idbGet(key);
  if (Array.isArray(kept?.songs)) {
    revalidateSongs(key, kept.revision);
    return kept.songs;
  }
  const revision = await libraryRevision().catch(() => null);
  const songs = await fetchAllSongs();
  if (revision) { idbSet(key, { revision, songs, savedAt: Date.now() }); }
  return songs;
});

export const search = (q) => MSTREAMAPI.search({ search: q });
// File-path matches only (the folder browser's search over sub-folders).
export const searchFiles = async (q) => (await MSTREAMAPI.search({ search: q, noArtists: true, noAlbums: true, noTitles: true })).files || [];

// ── Playlists ───────────────────────────────────────────────────────────

export async function refreshPlaylists() {
  invalidate('playlists');
  const list = await cached('playlists', () => MSTREAMAPI.getAllPlaylists());
  app.set({ playlists: list.map((p) => p.name) });
  return list;
}
export const playlistSongs = (name) => cached(`pl:${name}`, () => MSTREAMAPI.loadPlaylist(name));

export async function addToPlaylist(name, tracks) {
  for (const t of tracks) { await MSTREAMAPI.addToPlaylist(name, t.filepath); }
  invalidate(`pl:${name}`);
}
export async function createPlaylist(name, tracks = []) {
  await MSTREAMAPI.savePlaylist(name, tracks.map((t) => t.filepath));
  invalidate(`pl:${name}`);
  await refreshPlaylists();
}
export async function deletePlaylist(name) {
  await MSTREAMAPI.deletePlaylist(name);
  invalidate(`pl:${name}`);
  await refreshPlaylists();
}
export async function renamePlaylist(from, to) {
  await MSTREAMAPI.renamePlaylist(from, to);
  invalidate(`pl:${from}`);
  await refreshPlaylists();
}
export async function removeFromPlaylist(name, entry) {
  await MSTREAMAPI.removePlaylistSong(entry.id ?? entry.lokiId);
  invalidate(`pl:${name}`);
}
export async function reorderPlaylist(name, entries) {
  try {
    await MSTREAMAPI.reorderPlaylist(name, entries.map((e) => e.id ?? e.lokiId));
  } finally { invalidate(`pl:${name}`); }
}

// Share links: a public page that plays (and saves) these tracks and
// nothing else. days: null for a link that never expires.
export const shareUrl = (playlistId) => new URL('shared/' + playlistId, location.href.split('#')[0]).href;
export async function shareTracks(tracks, days = 14, name = '') {
  const res = await MSTREAMAPI.makeShared(tracks.map((t) => t.filepath), days, name);
  return { ...res, url: shareUrl(res.playlistId) };
}
export const sharedLinks = async () => (await MSTREAMAPI.listShared()).shares || [];
export const revokeShared = (playlistId) => MSTREAMAPI.revokeShared(playlistId);

// ── Peers (federation: a paired server's library, through ours) ─────────

export const peers = () => cached('peers', async () => (await MSTREAMAPI.federationPeers()).peers || []);
const peerCached = (id, key, fn) => cached(`peer:${id}:${key}`, fn);
export const peerAlbums = (id) => peerCached(id, 'albums', async () => (await MSTREAMAPI.peer.albums(id)).albums || []);
export const peerArtists = (id) => peerCached(id, 'artists', async () => (await MSTREAMAPI.peer.artists(id)).artists || []);
export const peerArtistAlbums = (id, artist) => peerCached(id, `artist:${artist}`, async () => (await MSTREAMAPI.peer.artistAlbums(id, { artist })).albums || []);
export const peerAlbumSongs = (id, album, albumArtist) => peerCached(id, `album:${album}|${albumArtist}`, () => {
  const body = { album };
  if (albumArtist) { body.album_artist = albumArtist; }
  return MSTREAMAPI.peer.albumSongs(id, body);
});
export const peerDir = (id, directory) => MSTREAMAPI.peer.dirparser(id, directory, true);
// A folder's tracks with their tags (the recursive listing is paths only).
export async function peerDirRecursive(id, directory) {
  const paths = (await MSTREAMAPI.peer.recursiveScan(id, directory)) || [];
  const meta = {};
  for (let i = 0; i < paths.length; i += 500) {
    Object.assign(meta, await MSTREAMAPI.peer.metadataBatch(id, paths.slice(i, i + 500)).catch(() => ({})));
  }
  return paths.map((p) => ({ filepath: p, metadata: meta[p]?.metadata || {} }));
}
export const peerSearch = (id, q) => MSTREAMAPI.peer.search(id, { search: q });

/**
 * A peer's answers as tracks this player can play and show: marked with the
 * peer (`federation`, as its queued songs are), covers through the art proxy.
 */
export function asPeerTracks(peer, list) {
  return (list || []).map((x) => (typeof x === 'string' ? { filepath: x, metadata: {} } : x)).filter((x) => x && x.filepath)
    .map((x) => {
      const m = { ...(x.metadata || {}) };
      if (m['album-art']) { m['album-art'] = `@peer:${peer.id}/${m['album-art']}`; }
      return { filepath: String(x.filepath).replace(/^\/+/, ''), metadata: m, federation: { peerId: peer.id, peerName: peer.name || 'peer' } };
    });
}

// ── Folders ─────────────────────────────────────────────────────────────

export const dir = (path) => MSTREAMAPI.dirparser(path);
export const dirRecursive = (path) => MSTREAMAPI.recursiveScan(path);
export const metadataBatch = (paths) => post('api/v1/db/metadata/batch', paths);

// Downloads go through a hidden form: the server
// answers with a zip attachment.
export function downloadForm(action, fields) {
  const s = server();
  let frame = document.getElementById('dl-frame');
  if (!frame) {
    frame = document.createElement('iframe');
    frame.id = 'dl-frame';
    frame.name = 'dl-frame';
    frame.hidden = true;
    document.body.appendChild(frame);
  }
  const form = document.createElement('form');
  form.method = 'POST';
  form.target = 'dl-frame';
  form.action = `${s.host}${action}?token=${encodeURIComponent(s.token || '')}`;
  Object.entries(fields).forEach(([k, v]) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = k;
    input.value = v;
    form.appendChild(input);
  });
  document.body.appendChild(form);
  form.submit();
  form.remove();
}
export const downloadTracks = (tracks) => downloadForm('api/v1/download/zip', { fileArray: JSON.stringify(tracks.map((t) => t.filepath)) });
export const downloadDirectory = (directory) => downloadForm('api/v1/download/directory', { directory });

// ── Server ──────────────────────────────────────────────────────────────

export const dbStatus = () => fetch(server().host + 'api/v1/db/status', { headers: { 'x-access-token': server().token } }).then((r) => r.json());
export const scanProgress = () => fetch(server().host + 'api/v1/scan/progress', { headers: { 'x-access-token': server().token } }).then((r) => r.json());
export async function startScan() {
  return post('api/v1/admin/db/scan/all', {});
}

export async function loadCounts() {
  // Artists as the pages count them (artist-split.js), not the server's list.
  const [al, ar, ge, st] = await Promise.allSettled([albums(), allSongs(), genres(), dbStatus()]);
  const { artistSeparators, artistExceptions, minorArtists: minorPrefs } = app.get();
  // Artists with few tracks kept off the lists count as their one "Other artists" entry.
  const index = ar.value ? artistIndex(ar.value, artistSeparators, artistExceptions) : null;
  const groups = index ? minorArtists(index, minorPrefs) : null;
  const counts = {
    albums: al.value ? al.value.filter((a) => !groups?.hiddenAlbums.has(serverAlbumKey(a))).length + (groups?.hiddenAlbums.size ? 1 : 0) : undefined,
    artists: index ? index.size - groups.hidden.size + (groups.other ? 1 : 0) : undefined,
    genres: ge.value?.length,
    tracks: st.value?.totalFileCount,
  };
  app.set({ counts: { ...app.get().counts, ...counts } });
}

export async function loadLikedCount() {
  const l = await liked().catch(() => []);
  app.set({ counts: { ...app.get().counts, liked: l.length } });
}
