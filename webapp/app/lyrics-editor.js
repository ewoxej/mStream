// The lyrics editor (the Lyrics page's Edit, or a track's ⋮ → Edit lyrics…):
// one text, plain or LRC, kept on the server through /api/v1/lyrics
// (src/api/lyrics.js); the music files stay as they are. Open with
// `app.set({ lyricsEditor: track })`. Offered when ping's `lyricsEdit` says so.
// While the track plays, "Stamp line" times the line the caret is in.
import { html, useEffect, useRef, useState } from './vendor/preact-htm.js';
import { app, useStore } from './store.js';
import * as P from './player.js';
import { playback } from './player.js';
import { Btn, IconBtn, Spinner } from './ui.js';
import { server, trackTitle, trackArtist } from './util.js';

async function call(method, filepath, text) {
  const s = server();
  const res = await fetch(s.host + 'api/v1/lyrics' + (method === 'POST' ? '' : `?path=${encodeURIComponent(filepath)}`), {
    method,
    headers: { 'Content-Type': 'application/json', 'x-access-token': s.token },
    body: method === 'POST' ? JSON.stringify({ filepath, text }) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  // "No lyrics" is an answer; it says when they were removed by hand.
  if (method === 'GET' && res.status === 404) { return { text: '', edited: json.source === 'user' }; }
  if (!res.ok) { throw new Error(json.error || `Error ${res.status}`); }
  const pick = (c) => c?.lyrics?.[c.default || 0];
  const entry = pick(json.syncedLyrics) || pick(json.lyrics);
  return { text: entry?.data || '', edited: entry?.source === 'user' };
}

const STAMPS = /^[ \t]*(?:\[\d+:\d+(?:\.\d+)?\][ \t]*)*/;
function stamp(sec) {
  const cs = Math.max(0, Math.round(sec * 100));
  const two = (n) => String(n).padStart(2, '0');
  return `[${two(Math.floor(cs / 6000))}:${two(Math.floor(cs / 100) % 60)}.${two(cs % 100)}]`;
}

export function LyricsEditor() {
  const track = useStore(app, (s) => s.lyricsEditor);
  return track ? html`<${Editor} key=${track.filepath} track=${track} />` : null;
}

function Editor({ track }) {
  const path = track.filepath.replace(/^\/+/, '');
  const [state, setState] = useState(null);   // { text, original, edited } | { error }
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const area = useRef();
  const { here, playing } = useStore(playback, (s) => ({
    here: String(s.currentPath || '').replace(/^\/+/, '') === path, playing: s.playing,
  }));
  const close = () => app.set({ lyricsEditor: null });
  const dirty = !!state && !state.error && state.text.trim() !== state.original.trim();
  // A stray click or Escape doesn't lose what was typed: Cancel does.
  const leave = () => { if (!dirty && !saving) { close(); } };

  useEffect(() => {
    let live = true;
    call('GET', path)
      .then((r) => { if (live) { const text = r.text.replace(/\r\n?/g, '\n'); setState({ text, original: text, edited: r.edited }); setTimeout(() => area.current?.focus(), 30); } })
      .catch((e) => { if (live) { setState({ error: e.message }); } });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    const key = (e) => { if (e.key === 'Escape') { leave(); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [dirty, saving]);

  async function send(method, done) {
    if (saving) { return; }
    setSaving(true);
    setError('');
    try {
      await call(method, path, method === 'POST' ? state.text : undefined);
      // The Lyrics page and the mini player read them again.
      app.set({ lyricsRev: app.get().lyricsRev + 1 });
      P.toast(done, 'success');
      close();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }
  const save = (e) => {
    e.preventDefault();
    if (dirty) { send('POST', state.text.trim() ? 'Lyrics saved' : 'Lyrics removed'); }
  };

  // The caret's line gets the playhead's time (instead of the one it had),
  // the caret goes on to the next line with words.
  const stampLine = () => {
    const el = area.current;
    const text = el.value;
    const from = text.lastIndexOf('\n', el.selectionStart - 1) + 1;
    const end = text.indexOf('\n', from);
    const line = text.slice(from, end < 0 ? text.length : end);
    const next = stamp(playback.get().currentTime) + line.replace(STAMPS, '');
    const out = text.slice(0, from) + next + text.slice(from + line.length);
    let caret = from + next.length;
    const rest = out.slice(caret).match(/^\s*\n/);
    if (rest) { caret += rest[0].length; }
    el.value = out;
    el.focus();
    el.setSelectionRange(caret, caret);
    setState({ ...state, text: out });
  };

  return html`<div class="scrim" onMouseDown=${(e) => { if (e.target === e.currentTarget) { leave(); } }}>
    <form class="dialog dg lyrics-editor" onSubmit=${save}>
      <div class="dg-head">
        <div class="dg-head-text">
          <div class="dialog-title">Edit lyrics</div>
          <div class="dialog-text">${[trackTitle(track), trackArtist(track)].filter(Boolean).join(' · ')}</div>
        </div>
        <${IconBtn} icon="close" title="Close" onClick=${close} />
      </div>
      ${!state ? html`<${Spinner} label="Loading the lyrics" />` : null}
      ${state?.error ? html`<div class="dialog-text">Can’t load the lyrics: ${state.error}</div>` : null}
      ${state && !state.error ? html`
        <textarea class="ly-edit" ref=${area} value=${state.text} spellcheck=${false} maxLength="200000" aria-label="Lyrics"
          placeholder=${'Paste or type the lyrics.\n\nFor synced lyrics start each line with its time:\n[00:12.50]First line'}
          onInput=${(e) => setState({ ...state, text: e.currentTarget.value })}></textarea>
        ${here ? html`<div class="ly-edit-tools">
          <${IconBtn} icon=${playing ? 'pause' : 'play_arrow'} title=${playing ? 'Pause' : 'Play'} size=${18} onClick=${() => P.playPause()} />
          <${Btn} icon="timer" title="Put the current time on the line the cursor is in" onClick=${stampLine}>Stamp line</${Btn}>
        </div>` : null}
        <div class="dialog-note">Kept on this server, for everyone who uses it; the file itself is not changed. In synced lyrics, lines without a time are not shown. An empty text removes the lyrics.</div>` : null}
      ${error ? html`<div class="dialog-text tag-error">${error}</div>` : null}
      <div class="dialog-actions">
        ${state?.edited ? html`<${Btn} kind="ghost" class="ly-restore" disabled=${saving} title="Drop the edit and read the lyrics from the file again"
          onClick=${() => send('DELETE', 'Original lyrics restored')}>Restore original</${Btn}>` : null}
        <${Btn} kind="ghost" onClick=${close}>Cancel</${Btn}>
        <button type="submit" class="btn btn-primary" disabled=${!dirty || saving}>${saving ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  </div>`;
}
