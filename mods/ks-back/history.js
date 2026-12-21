// ks-back's history of places, kept pure (no herdr import) so tests can run it under node.
// A place is { space, tab, pane }. `back` and `fwd` are stacks: the last item is the nearest.

export const DWELL_MS = 800; // a place you only passed through on the way (space.next ×3) is not kept
export const MAX = 50;
export const ARRIVE_MS = 3000; // how long a jump waits to land before a move counts as your own

export const same = (a, b) => Boolean(a && b && a.tab === b.tab && (a.pane ?? null) === (b.pane ?? null));

export const start = () => ({ back: [], fwd: [], cur: null, since: 0, going: null, goingAt: 0 });

// Where you are now. A jump landing (same tab) changes no list; a move of your own puts the place you
// leave on the back list (if you stayed long enough, or the list is empty) and clears the forward list.
export function moved(h, place, now) {
  if (!place?.tab) return h;
  if (h.going && now - h.goingAt > ARRIVE_MS) h = { ...h, going: null };
  if (same(h.cur, place)) return h;
  if (h.going && h.going.tab === place.tab) return { ...h, cur: place, since: now, going: null };
  const keep = h.cur && (now - h.since >= DWELL_MS || !h.back.length);
  const back = keep ? [...h.back.filter((p) => !same(p, h.cur)), h.cur].slice(-MAX) : h.back;
  return { back, fwd: [], cur: place, since: now, going: null, goingAt: 0 };
}

// Back (dir -1) or forward (+1): the nearest place on that list that still exists. Places that closed
// are dropped on the way. Returns the new history and the place to show (null: nowhere to go).
export function jump(h, dir, alive, now) {
  const from = [...(dir < 0 ? h.back : h.fwd)], to = [...(dir < 0 ? h.fwd : h.back)];
  let place = null;
  while (from.length) {
    const p = from.pop();
    if (alive(p) && !same(p, h.cur)) { place = p; break; }
  }
  if (place && h.cur) to.push(h.cur);
  const lists = dir < 0 ? { back: from, fwd: to } : { back: to, fwd: from };
  return { h: { ...h, ...lists, ...(place ? { going: place, goingAt: now } : {}) }, place };
}
