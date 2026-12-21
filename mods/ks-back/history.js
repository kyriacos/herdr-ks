// ks-back's history of places, kept pure (no herdr import) so tests can run it under node.
// A place is { space, tab, pane }. `back` is a stack of the places before this one: the last is the nearest.

export const DWELL_MS = 800; // a place you only passed through on the way (space.next ×3) is not kept
export const MAX = 50;
export const ARRIVE_MS = 3000; // how long a jump waits to land before a move counts as your own

export const same = (a, b) => Boolean(a && b && a.tab === b.tab && (a.pane ?? null) === (b.pane ?? null));

export const start = () => ({ back: [], cur: null, since: 0, going: null, goingAt: 0 });

// Where you are now. A jump landing (same tab) changes no list; a move of your own puts the place you
// leave on the back list (if you stayed long enough, or the list is empty).
export function moved(h, place, now) {
  if (!place?.tab) return h;
  if (h.going && now - h.goingAt > ARRIVE_MS) h = { ...h, going: null };
  if (same(h.cur, place)) return h;
  if (h.going && h.going.tab === place.tab) return { ...h, cur: place, since: now, going: null };
  const keep = h.cur && (now - h.since >= DWELL_MS || !h.back.length);
  const back = keep ? [...h.back.filter((p) => !same(p, h.cur)), h.cur].slice(-MAX) : h.back;
  return { back, cur: place, since: now, going: null, goingAt: 0 };
}

// Back to the place before this one, like vim's ctrl-^ or cmd-tab: the place you leave becomes the one
// before, so pressing again comes back here. Places that closed are dropped on the way. Returns the new
// history and the place to show (null: nowhere to go).
export function toggle(h, alive, now) {
  const back = [...h.back];
  let place = null;
  while (back.length) {
    const p = back.pop();
    if (alive(p) && !same(p, h.cur)) { place = p; break; }
  }
  if (!place) return { h: { ...h, back }, place: null };
  if (h.cur) back.push(h.cur);
  return { h: { ...h, back: back.filter((p, i) => i === back.length - 1 || !same(p, h.cur)), going: place, goingAt: now }, place };
}
