// ks-back's history (mods/ks-back/history.js): what back and forward go to. Run with scripts/test.sh.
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

test("back goes to the place before, and again goes back the one more", () => {
  let { h, t } = visit(["a", "b", "c"]);
  let r = H.jump(h, -1, all, t);
  assert.equal(r.place.tab, "b");
  h = H.moved(r.h, r.place, t + 100); // the jump lands
  r = H.jump(h, -1, all, t + 3000);
  assert.equal(r.place.tab, "a");
});

test("forward undoes back; a move of your own clears forward", () => {
  let { h, t } = visit(["a", "b"]);
  let r = H.jump(h, -1, all, t);
  h = H.moved(r.h, r.place, t + 50);
  r = H.jump(h, 1, all, t + 2000);
  assert.equal(r.place.tab, "b");
  h = H.moved(r.h, r.place, t + 2050);
  h = H.moved(h, P("z"), t + 5000);
  assert.equal(H.jump(h, 1, all, t + 9000).place, null);
});

test("places you only passed through are not kept", () => {
  let h = H.start();
  h = H.moved(h, P("a"), 0);
  h = H.moved(h, P("b"), 5000);
  h = H.moved(h, P("c"), 5100); // b for 100 ms
  h = H.moved(h, P("d"), 5200);
  assert.deepEqual(h.back.map((p) => p.tab), ["a"]);
});

test("closed places are skipped and dropped", () => {
  const { h, t } = visit(["a", "b", "c"]);
  const r = H.jump(h, -1, (p) => p.tab !== "b", t);
  assert.equal(r.place.tab, "a");
  assert.deepEqual(r.h.back, []);
});

test("nowhere to go changes nothing visible", () => {
  const h = H.moved(H.start(), P("a"), 0);
  const r = H.jump(h, -1, all, 10);
  assert.equal(r.place, null);
  assert.equal(r.h.cur.tab, "a");
});

test("a place visited twice is kept once, nearest last", () => {
  const { h } = visit(["a", "b", "a", "c"]);
  assert.deepEqual(h.back.map((p) => p.tab), ["b", "a"]);
});
