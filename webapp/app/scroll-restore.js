// Back (or forward) to a page lands where it was left: each history entry
// keeps the scroll positions of the page's scrollers (history.state.scroll),
// written while scrolling. A page reached by a link is a new entry with no
// positions, so it starts at the top.
//
// The page's content often arrives after the route changes (the list is
// fetched, or windowed rows need a height first), so a restore retries for a
// moment until each scroller is tall enough, and gives up as soon as the user
// scrolls by hand.

const SCROLLERS = '.main .scroll, .main .tt-scroll';
const scrollers = () => [...document.querySelectorAll(SCROLLERS)];

let pending = null;   // the hash the pending save belongs to
let timer = 0;
let restoring = false;
let gen = 0;

function save() {
  clearTimeout(timer);
  timer = 0;
  // A save from the page we left must not land on the entry we came to.
  if (pending !== location.hash) { pending = null; return; }
  pending = null;
  const scroll = scrollers().map((el) => Math.round(el.scrollTop));
  try {
    history.replaceState({ ...(history.state || {}), scroll }, '');
  } catch (_) { /* Safari caps replaceState calls; a lost save only costs the position */ }
}

function onScroll(e) {
  if (restoring || !(e.target instanceof Element) || !e.target.matches(SCROLLERS)) { return; }
  pending = location.hash;
  if (!timer) { timer = setTimeout(save, 200); }
}

// The click that leaves the page comes before the hash changes: save then.
const flush = () => { if (timer) { save(); } };

// A restore runs until it is done, a newer one starts, or the user scrolls.
function stopRestore() { gen++; restoring = false; }

function restore() {
  stopRestore();
  const want = history.state?.scroll;
  if (!Array.isArray(want) || !want.some((y) => y > 0)) { return; }
  const mine = gen;
  restoring = true;
  const until = performance.now() + 2500;
  const step = () => {
    if (mine !== gen) { return; }
    const els = scrollers();
    let done = els.length >= want.length;
    els.forEach((el, i) => {
      const y = want[i] || 0;
      if (!y) { return; }
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = Math.min(y, max);
      if (max < y) { done = false; }
    });
    if (done || performance.now() > until) { restoring = false; } else { requestAnimationFrame(step); }
  };
  // After the new page has rendered (Preact renders on its next tick).
  setTimeout(() => requestAnimationFrame(step), 0);
}

export function initScrollRestore() {
  if ('scrollRestoration' in history) { history.scrollRestoration = 'manual'; }
  document.addEventListener('scroll', onScroll, true);   // scroll doesn't bubble: capture
  document.addEventListener('pointerdown', flush, true);
  document.addEventListener('keydown', flush, true);
  ['wheel', 'touchstart', 'pointerdown'].forEach((t) => document.addEventListener(t, stopRestore, { capture: true, passive: true }));
  window.addEventListener('hashchange', () => { flush(); restore(); });
  window.addEventListener('popstate', flush);
}
