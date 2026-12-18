import { nanoid } from 'nanoid';
import jwt from 'jsonwebtoken';
import winston from 'winston';
import path from 'path';
import fs from 'fs/promises';
import Joi from 'joi';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import { joiValidate } from '../util/validation.js';
import WebError from '../util/web-error.js';

function lookupShared(playlistId) {
  const d = db.getDB();
  const row = d.prepare(`
    SELECT s.*, u.username FROM shared_playlists s
    LEFT JOIN users u ON u.id = s.user_id
    WHERE s.share_id = ?
  `).get(playlistId);

  if (!row) { throw new WebError('Playlist Not Found', 404); }

  // Verify the token is still valid. An expired or forged share token is a
  // 401, not an unhandled error that falls through to a generic 500.
  try {
    jwt.verify(row.token, config.program.secret);
  } catch (err) {
    winston.warn(`Rejected invalid share token for playlist '${playlistId}': ${err.message}`);
    throw new WebError('Share Link Expired', 401);
  }

  return {
    token: row.token,
    playlist: JSON.parse(row.playlist_json),
    name: row.description || null,
    user: row.username || null,
    expires: row.expires
  };
}

export function lookupPlaylist(playlistId) {
  return lookupShared(playlistId);
}

export function setupBeforeSecurity(mstream) {
  mstream.get('/shared/:playlistId', async (req, res) => {
    if (req.path.endsWith('/')) {
      const matchEnd = req.path.match(/(\/)+$/g);
      const queryString = req.url.match(/(\?.*)/g) === null ? '' : req.url.match(/(\?.*)/g);
      return res.redirect(301, req.path.slice(0, (matchEnd[0].length) * -1) + queryString[0]);
    }

    if (!req.params.playlistId) { throw new WebError('Validation Error', 400); }
    let sharePage = await fs.readFile(path.join(config.program.webAppDirectory, 'shared/index.html'), 'utf-8');
    sharePage = sharePage.replace(
      '<script></script>',
      // `<` escaped: a name or a path holding `</script>` must not end the tag.
      () => `<script>const sharedPlaylist = ${JSON.stringify(lookupShared(req.params.playlistId)).replace(/</g, '\\u003c')}</script>`
    );
    res.send(sharePage);
  });

  mstream.get('/api/v1/shared/:playlistId', (req, res) => {
    if (!req.params.playlistId) { throw new WebError('Validation Error', 400); }
    res.json(lookupShared(req.params.playlistId));
  });
}

export function setupAfterSecurity(mstream) {
  const d = () => db.getDB();

  mstream.post('/api/v1/share', (req, res) => {
    const schema = Joi.object({
      // Bounded at the producer (2026-07 audit M3): share blobs are
      // written by NON-admin users but read back in bulk by admin
      // surfaces, so an unbounded array here is someone else's memory
      // problem later. 5000 tracks is far past any real shared playlist;
      // the per-item cap rejects degenerate megabyte "paths".
      playlist: Joi.array().items(Joi.string().max(4096)).min(1).max(5000).required(),
      time: Joi.number().integer().positive().max(3650).optional(),
      // What the page shows as its title: the playlist's name, usually.
      name: Joi.string().trim().max(200).allow('').optional()
    });
    joiValidate(schema, req.body);

    // Only what this user can play goes into a link: the token acts as its
    // maker, so a path outside their libraries would never play anyway.
    for (const f of req.body.playlist) {
      const vp = f.split('/')[0];
      if (!req.user.vpaths?.includes(vp)) { throw new WebError(`Not in your libraries: ${f}`, 403); }
    }

    const shareId = nanoid(10);

    const tokenData = {
      playlistId: shareId,
      shareToken: true,
      username: req.user.username
    };

    const jwtOptions = {};
    if (req.body.time) { jwtOptions.expiresIn = `${req.body.time}d`; }
    const token = jwt.sign(tokenData, config.program.secret, jwtOptions);

    const expires = req.body.time ? jwt.verify(token, config.program.secret).exp : null;
    const name = req.body.name || null;

    d().prepare(`
      INSERT INTO shared_playlists (share_id, playlist_json, user_id, expires, token, description)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(shareId, JSON.stringify(req.body.playlist), req.user.id, expires, token, name);

    res.json({
      playlistId: shareId,
      playlist: req.body.playlist,
      name,
      user: req.user.username,
      expires: expires,
      token: token
    });
  });

  // The links this user made (expired ones until the hourly sweep takes
  // them), newest first. Track counts, not track lists: see admin.js.
  mstream.get('/api/v1/share', (req, res) => {
    const rows = d().prepare(`
      SELECT share_id, description, expires, created_at,
             CASE WHEN json_valid(playlist_json)
                  THEN json_array_length(playlist_json) ELSE 0 END AS track_count
      FROM shared_playlists WHERE user_id = ?
      ORDER BY id DESC
    `).all(req.user.id);
    const now = Math.floor(Date.now() / 1000);
    res.json({
      shares: rows.map(r => ({
        playlistId: r.share_id,
        name: r.description,
        trackCount: r.track_count,
        expires: r.expires,
        expired: r.expires != null && r.expires < now,
        created: r.created_at
      }))
    });
  });

  // Revoke a link: its token stops working at once (the auth wall looks the
  // share up on every request). Own links only; an admin may revoke any.
  mstream.delete('/api/v1/share/:playlistId', (req, res) => {
    const row = d().prepare('SELECT user_id FROM shared_playlists WHERE share_id = ?').get(req.params.playlistId);
    if (!row || (row.user_id !== req.user.id && req.user.admin !== true)) {
      throw new WebError('Playlist Not Found', 404);
    }
    d().prepare('DELETE FROM shared_playlists WHERE share_id = ?').run(req.params.playlistId);
    res.json({});
  });
}
