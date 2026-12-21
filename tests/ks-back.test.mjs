// ks-back's history (mods/ks-back/history.js): where ⌃- goes. Run with scripts/test.sh.
import assert from "node:assert/strict";
import * as H from "../mods/ks-back/history.js";

const test = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; } };
const P = (tab, pane = "p" + tab) => ({ space: "s" + tab, tab, pane });
const all = () => true;

// Visit places one after another, staying `stay` ms on each.
const visit = (tabs, stay = 2000) => {
  let h = H.start(), t = 0;
  for (const x of tabs) { h = H.moved(h, P(x), t); t += stay; }
  return { h, t };
};
// Press ⌃- and let the jump land.
const press = (h, t, alive = all) => {
  const r = H.toggle(h, alive, t);
  return { h: r.place ? H.moved(r.h, r.place, t + 100) : r.h, place: r.place };
};

test("it switches between the last two places, both ways", () => {
  let { h, t } = visit(["a", "b", "c"]);
  let r = press(h, t);
  assert.equal(r.place.tab, "b");
  r = press(r.h, t + 2000);
  assert.equal(r.place.tab, "c");
  r = press(r.h, t + 4000);
  assert.equal(r.place.tab, "b");
});

test("after a move of your own, it goes to where you just left", () => {
  let { h, t } = visit(["a", "b"]);
  let r = press(h, t); // at a
  h = H.moved(r.h, P("z"), t + 3000); // a for 3 s, then z
  assert.equal(press(h, t + 6000).place.tab, "a");
});

test("places you only passed through are not kept", () => {
  let h = H.start();
  h = H.moved(h, P("a"), 0);
  h = H.moved(h, P("b"), 5000);
  h = H.moved(h, P("c"), 5100); // b for 100 ms
  h = H.moved(h, P("d"), 5200);
  assert.deepEqual(h.back.map((p) => p.tab), ["a"]);
});

test("a closed place is skipped for the one before it", () => {
  const { h, t } = visit(["a", "b", "c"]);
  const r = H.toggle(h, (p) => p.tab !== "b", t);
  assert.equal(r.place.tab, "a");
  assert.deepEqual(r.h.back.map((p) => p.tab), ["c"]);
});

test("nowhere to go changes nothing visible", () => {
  const h = H.moved(H.start(), P("a"), 0);
  const r = H.toggle(h, all, 10);
  assert.equal(r.place, null);
  assert.equal(r.h.cur.tab, "a");
});

test("a place visited twice is kept once, nearest last", () => {
  const { h } = visit(["a", "b", "a", "c"]);
  assert.deepEqual(h.back.map((p) => p.tab), ["b", "a"]);
});
