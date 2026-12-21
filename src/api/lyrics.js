/**
 * GET /api/v1/lyrics — default mStream lyrics endpoint.
 *
 * Looks up a track by its filepath (the canonical mStream v1 key — the
 * same `<vpath>/<relpath>` the player already streams via /media) and
 * returns the lyrics stored on that track. Reads only what's on the track
 * row (populated by the scanner + the proactive backfill worker); it never
 * fetches.
 *
 * (The response is intentionally forward-looking: lyrics are grouped into two
 * typed containers — plain `lyrics` and timed `syncedLyrics` — each a
 * `{ default, lyrics: [] }` list of variants, so we can carry multiple
 * sources / translations per type later without a breaking change. Today
 * each container holds 0 or 1 entry.)
 *
 * Response (200):
 *   {
 *     lyrics:       { default: 0, lyrics: [ { lang, source, data } ] },  // plain text
 *     syncedLyrics: { default: 0, lyrics: [ { lang, source, data } ] },  // raw LRC
 *   }
 *   - each entry's `data` is the raw stored content; the container tells
 *     the client whether to render it as plain text or parse it as LRC.
 *   - `default` indexes the preferred entry; an empty container is `[]`.
 *   - `lang` / `source` are per-entry provenance (track-level today).
 *
 * 400 — missing `path` query param.
 * 404 — { error: 'No lyrics found' } when the track has no lyrics of
 *       either type (or no track matches the path in the caller's libraries).
 *
 * POST /api/v1/lyrics   { filepath, text } — the user's own text instead.
 * DELETE /api/v1/lyrics?path= — back to what the file (or a provider) says.
 *
 *   An edit is a lyrics_cache row with source 'user', keyed like every other
 *   row on the track's canonical hash, so it follows the file through tag
 *   edits and renames (hash-migration.js) and covers its duplicates. It wins
 *   over the track row, which a rescan may refill from the file; the files
 *   themselves are never touched. An empty text means "no lyrics". The track
 *   row gets the text as well, for search and the has-lyrics flags.
 *
 * Auth: behind the main mStream auth wall (req.user). The lookup is scoped
 * to the user's visible libraries (vpaths); a path outside them resolves to
 * no row → 404.
 */

import path from 'node:path';
import Joi from 'joi';
import winston from 'winston';
import { parseFile } from 'music-metadata';
import * as db from '../db/manager.js';
import * as vpath from '../util/vpath.js';
import * as lrclib from './lyrics-cache.js';
import { extractLyrics } from '../db/lyrics-extraction.js';
import { lrcToSearchText } from '../util/lrc-parser.js';
import { joiValidate } from '../util/validation.js';
import WebError from '../util/web-error.js';

// Resolve a track by its `<vpath>/<relpath>` filepath — the canonical
// mStream key. Goes through vpath.getVPathInfo (the same resolver
// pullMetaData uses) so the lookup is PINNED to the specific library named
// by the vpath, the per-vpath access check is enforced, and `../` is
// normalised away. A DB key lookup — it never touches the filesystem.
//
// Returns null (→ 404) when the vpath is outside the caller's libraries,
// the library is unknown, or no track matches.
function lookupByFilepath(req, filepath) {
  let pathInfo;
  try {
    pathInfo = vpath.getVPathInfo(filepath, req.user);
  } catch (err) {
    // Out-of-scope vpath / unknown library / path-escape attempt. Rejected
    // vpaths are a probing signal — log the cause (catch-must-log) rather
    // than silently 404.
    winston.warn(`[lyrics] rejected path "${filepath}" for user `
      + `${req.user?.username || '?'}: ${err.message}`);
    return null;
  }
  const lib = db.getLibraryByName(pathInfo.vpath);
  if (!lib) { return null; }
  return db.getDB().prepare(`
    SELECT t.id, t.audio_hash, t.file_hash,
           t.lyrics_embedded, t.lyrics_synced_lrc, t.lyrics_lang, t.lyrics_source
    FROM tracks t
    WHERE t.filepath = ? AND t.library_id = ?
    LIMIT 1
  `).get(pathInfo.relativePath, lib.id);
}

const canonHashOf = (row) => row.audio_hash || row.file_hash || null;

// Resolve the lyric strings + provenance for a track row. Precedence:
// the user's edit (which may be "none") → local lyrics on the row → a read-only `lyrics_cache` 'hit' (a duplicate-
// hash twin the backfill cached but hasn't copied across) → nothing.
function resolveTrackLyrics(row) {
  const canonHash = canonHashOf(row);
  const cached = canonHash ? lrclib.getCached(canonHash) : null;
  if (cached?.source === 'user') {
    return { plain: cached.plain || null, syncedLrc: cached.synced_lrc || null, lang: cached.lang || null, source: 'user' };
  }
  if (row.lyrics_embedded || row.lyrics_synced_lrc) {
    return {
      plain:     row.lyrics_embedded   || null,
      syncedLrc: row.lyrics_synced_lrc || null,
      lang:      row.lyrics_lang       || null,
      source:    row.lyrics_source     || null,
    };
  }
  if (cached && cached.status === 'hit') {
    return {
      plain:     cached.plain      || null,
      syncedLrc: cached.synced_lrc || null,
      lang:      cached.lang       || row.lyrics_lang || null,
      source:    cached.source     || null,
    };
  }
  return { plain: null, syncedLrc: null, lang: null, source: null };
}

// Build the forward-looking response from a track row. Returns null when
// the track has no lyrics of either type (→ caller answers 404).
function buildLyricsResponse(row) {
  const r = resolveTrackLyrics(row);
  const entry = (data) => ({ lang: r.lang || null, source: r.source || null, data });
  const plain  = r.plain     ? [entry(r.plain)]     : [];
  const synced = r.syncedLrc ? [entry(r.syncedLrc)] : [];
  if (plain.length === 0 && synced.length === 0) { return null; }
  return {
    lyrics:       { default: 0, lyrics: plain },
    syncedLyrics: { default: 0, lyrics: synced },
  };
}

// ── Editing ───────────────────────────────────────────────────────────────

// Lyrics are shared by everyone on the server, as tags are: the same right.
export function canEditLyrics(user) {
  return user.allow_file_modify !== false && user.allow_file_modify !== 0;
}

// LRC when a line starts with a [mm:ss.xx] stamp and has words after it.
const isLrc = (text) => /^[ \t]*(?:\[\d+:\d+(?:\.\d+)?\][ \t]*)+[^\s[]/m.test(text);

// Every track with this audio: `audio_hash`, or `file_hash` for files that
// have none.
const TWINS = '(audio_hash = ? OR (audio_hash IS NULL AND file_hash = ?))';

function editableTrack(req, filepath) {
  if (!canEditLyrics(req.user)) { throw new WebError('Editing lyrics is not allowed', 403); }
  const row = lookupByFilepath(req, filepath);
  if (!row) { throw new WebError('Track not found', 404); }
  const hash = canonHashOf(row);
  if (!hash) { throw new WebError('The track is not scanned yet', 409); }
  return { row, hash };
}

const UPDATE_TRACK = `UPDATE tracks SET lyrics_embedded = ?, lyrics_synced_lrc = ?, lyrics_search_text = ?,
  lyrics_lang = ?, lyrics_source = ?`;

function saveEdit(hash, text, lang) {
  const synced = text && isLrc(text) ? text : null;
  const plain = text && !synced ? text : null;
  db.transaction(() => {
    db.getDB().prepare(`
      INSERT INTO lyrics_cache (audio_hash, status, synced_lrc, plain, lang, source, fetched_at)
      VALUES (?, 'hit', ?, ?, ?, 'user', ?)
      ON CONFLICT(audio_hash) DO UPDATE SET status = excluded.status, synced_lrc = excluded.synced_lrc,
        plain = excluded.plain, lang = excluded.lang, source = excluded.source, fetched_at = excluded.fetched_at
    `).run(hash, synced, plain, lang, Date.now());
    db.getDB().prepare(`${UPDATE_TRACK} WHERE ${TWINS}`)
      .run(plain, synced, lrcToSearchText(synced), lang, 'user', hash, hash);
  });
}

// Drop the edit and read the lyrics from the files again (tags, .lrc / .txt).
// Lyrics that came from a provider are fetched again by the next backfill.
async function revertEdit(hash) {
  const twins = db.getDB().prepare(`
    SELECT t.id, t.filepath, l.root_path FROM tracks t JOIN libraries l ON l.id = t.library_id
    WHERE ${TWINS.replaceAll('audio_hash', 't.audio_hash').replaceAll('file_hash', 't.file_hash')}`).all(hash, hash);
  const found = [];
  for (const t of twins) {
    const full = path.join(t.root_path, t.filepath);
    let meta = null;
    try {
      meta = await parseFile(full, { duration: false, skipCovers: true });
    } catch (err) {
      winston.warn(`[lyrics] can't read the tags of ${full}: ${err.message}`);
    }
    found.push([t.id, extractLyrics(meta?.common, full, meta?.native)]);
  }
  db.transaction(() => {
    db.getDB().prepare("DELETE FROM lyrics_cache WHERE audio_hash = ? AND source = 'user'").run(hash);
    const update = db.getDB().prepare(`${UPDATE_TRACK}, lyrics_sidecar_mtime = ? WHERE id = ?`);
    for (const [id, l] of found) {
      const source = l.lyricsSidecarMtime != null ? 'sidecar' : (l.lyricsEmbedded || l.lyricsSyncedLrc) ? 'embedded' : null;
      update.run(l.lyricsEmbedded, l.lyricsSyncedLrc, lrcToSearchText(l.lyricsSyncedLrc), l.lyricsLang, source, l.lyricsSidecarMtime, id);
    }
  });
}

const NO_LYRICS = { lyrics: { default: 0, lyrics: [] }, syncedLyrics: { default: 0, lyrics: [] } };

export function setup(mstream) {
  mstream.post('/api/v1/lyrics', (req, res) => {
    const { value } = joiValidate(Joi.object({
      filepath: Joi.string().required(),
      text: Joi.string().allow('').max(200_000).required(),
    }), req.body);
    const { row, hash } = editableTrack(req, value.filepath);
    const text = value.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    saveEdit(hash, text, resolveTrackLyrics(row).lang);
    winston.info(`Lyrics edited by ${req.user.username}: ${value.filepath}`);
    res.json(buildLyricsResponse(lookupByFilepath(req, value.filepath)) || NO_LYRICS);
  });

  mstream.delete('/api/v1/lyrics', async (req, res) => {
    const filepath = req.query.path ? String(req.query.path).trim() : '';
    if (!filepath) { throw new WebError('Missing required query param: path', 400); }
    const { hash } = editableTrack(req, filepath);
    if (lrclib.getCached(hash)?.source === 'user') {
      await revertEdit(hash);
      winston.info(`Lyrics edit undone by ${req.user.username}: ${filepath}`);
    }
    res.json(buildLyricsResponse(lookupByFilepath(req, filepath)) || NO_LYRICS);
  });

  mstream.get('/api/v1/lyrics', (req, res) => {
    const filepath = req.query.path ? String(req.query.path).trim() : '';
    if (!filepath) {
      return res.status(400).json({ error: 'Missing required query param: path' });
    }
    const row = lookupByFilepath(req, filepath);
    const body = row ? buildLyricsResponse(row) : null;
    if (!body) {
      // `source: 'user'`: there are none because someone removed them.
      const removed = row && resolveTrackLyrics(row).source === 'user';
      return res.status(404).json({ error: 'No lyrics found', ...(removed ? { source: 'user' } : {}) });
    }
    return res.json(body);
  });
}
