// A small observable store and the hash router. Components read with
// useStore(store, selector) and re-render only when the selected value
// changes (shallow compare).
import { useEffect, useRef, useState } from './vendor/preact-htm.js';
import { DEFAULT_SEPARATORS, DEFAULT_EXCEPTIONS, DEFAULT_MINOR } from './artist-split.js';

export function createStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    get: () => state,
    set(patch) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
      listeners.forEach((fn) => fn(state));
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

function shallowEqual(a, b) {
  if (Object.is(a, b)) { return true; }
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) { return false; }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) { return false; }
  return ka.every((k) => Object.is(a[k], b[k]));
}

export function useStore(store, selector = (s) => s) {
  const [, force] = useState(0);
  const sel = useRef(selector);
  sel.current = selector;
  const value = selector(store.get());
  const last = useRef(value);
  last.current = value;
  useEffect(() => {
    const check = (s) => {
      const next = sel.current(s);
      if (!shallowEqual(next, last.current)) { force((n) => n + 1); }
    };
    const off = store.subscribe(check);
    // Effects run after paint: catch an update that landed in between.
    check(store.get());
    return off;
  }, [store]);
  return value;
}

// ── App state ───────────────────────────────────────────────────────────

const LS_KEY = 'zenelo.ui';
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (_) { return {}; }
}
const prefs = loadPrefs();

// Small windows: below this width the
// queue is a drawer over the page instead of a column, closed by default.
// The wide-window choice (open / closed) is kept apart and comes back when
// the window grows again.
const narrowQuery = window.matchMedia('(max-width: 1180px)');
let wideQueueOpen = prefs.queueOpen !== false;

export const app = createStore({
  route: parseHash(),
  narrow: narrowQuery.matches,
  queueOpen: narrowQuery.matches ? false : prefs.queueOpen !== false,
  // Phone-sized windows (app.css, max-width 640px): Now Playing opened from the mini player.
  nowOpen: false,
  // The floating (picture-in-picture) player window is open (pip.js).
  pipOpen: false,
  albumView: prefs.albumView || 'grid',
  artistView: prefs.artistView || 'grid',
  // Per-page sort: { albums: { key, dir }, artists: …, tracks: …, folders: … }.
  // Albums kept theirs under albumSort before the other pages had one.
  sorts: { ...(prefs.albumSort ? { albums: prefs.albumSort } : {}), ...(prefs.sorts || {}) },
  // Track table columns, in order (ids from ui.js TRACK_COLUMNS); null = default.
  trackCols: Array.isArray(prefs.trackCols) ? prefs.trackCols : null,
  // Home sections in order with how each shows: [{ id, mode }]; null = default.
  home: Array.isArray(prefs.home) ? prefs.home : null,
  // The folder the browser opens on and its Home button leads to ("music/Rock"), '' = the libraries.
  homeFolder: typeof prefs.homeFolder === 'string' ? prefs.homeFolder : '',
  // Sidebar items per group, in order, with on / off (nav.js); null = default.
  sidebar: prefs.sidebar && typeof prefs.sidebar === 'object' ? prefs.sidebar : null,
  // Tracks of the queue fetched whole ahead of playing (prefetch.js), 0 = off.
  prefetchAhead: Number.isInteger(prefs.prefetchAhead) ? prefs.prefetchAhead : 2,
  // How an artist tag naming several is cut into artists (artist-split.js), and names never cut.
  artistSeparators: Array.isArray(prefs.artistSeparators) ? prefs.artistSeparators : DEFAULT_SEPARATORS,
  artistExceptions: Array.isArray(prefs.artistExceptions) ? prefs.artistExceptions : DEFAULT_EXCEPTIONS,
  // Artists with few tracks kept off the lists (artist-split.js minorArtists): { threshold, mode }.
  minorArtists: prefs.minorArtists && typeof prefs.minorArtists === 'object' ? { ...DEFAULT_MINOR, ...prefs.minorArtists } : DEFAULT_MINOR,
  // Library facts filled in after boot (server/ping + counts).
  server: null,
  // What the server offers (its ping): Discover, Sonic Path, Stats, …
  features: {},
  counts: {},
  playlists: [],
  likes: {},            // filepath → true/false, overrides fetched metadata
  menu: null,           // open context menu: { x, y, items }
  dialog: null,         // open prompt dialog
  tagEditor: null,      // the track whose tags are being edited (tag-editor.js)
  lyricsEditor: null,   // the track whose lyrics are being edited (lyrics-editor.js)
  lyricsRev: 0,         // goes up when lyrics were edited: they are read again
  peerGet: null,        // { track, scope }: a peer's track to copy into this library (main.js PeerGetLayer)
  toasts: [],
});

narrowQuery.addEventListener('change', (e) => {
  app.set({ narrow: e.matches, queueOpen: e.matches ? false : wideQueueOpen });
});

// Set app state that is a preference and keep it.
export function setPref(patch) { app.set(patch); savePrefs(); }

export function savePrefs() {
  const s = app.get();
  // The drawer opening and closing in a small window isn't a preference.
  if (!s.narrow) { wideQueueOpen = s.queueOpen; }
  try {
    localStorage.setItem(LS_KEY, JSON.stringify({
      queueOpen: wideQueueOpen, albumView: s.albumView, artistView: s.artistView, sorts: s.sorts,
      trackCols: s.trackCols, home: s.home, homeFolder: s.homeFolder, sidebar: s.sidebar,
      prefetchAhead: s.prefetchAhead, artistSeparators: s.artistSeparators, artistExceptions: s.artistExceptions, minorArtists: s.minorArtists,
    }));
  } catch (_) { /* private mode */ }
}

// ── Router ──────────────────────────────────────────────────────────────
// #/albums, #/album/<name>?artist=…, #/folders/music/a/b, #/settings/playback

export function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [pathPart, query = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  const params = Object.fromEntries(new URLSearchParams(query));
  return { screen: parts[0] || 'home', args: parts.slice(1), params };
}

export function href(screen, ...args) {
  let params = null;
  if (args.length && typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null) {
    params = args.pop();
  }
  const path = [screen, ...args.filter((a) => a !== undefined && a !== null && a !== '')]
    .map((p) => String(p).split('/').map(encodeURIComponent).join('/')).join('/');
  const q = params ? new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString() : '';
  return '#/' + path + (q ? '?' + q : '');
}

export function go(screen, ...args) { location.hash = href(screen, ...args).slice(1); }

window.addEventListener('hashchange', () => {
  // Going somewhere closes the queue drawer of a small window.
  app.set({ route: parseHash(), menu: null, nowOpen: false, ...(app.get().narrow ? { queueOpen: false } : {}) });
});
