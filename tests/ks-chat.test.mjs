// ks-chat's rules (mods/ks-chat/model.js): the queue, placeholders, pins and pictures. Run with scripts/test.sh,
// which copies the shared files the model imports into the mod's lib/ first.
import assert from "node:assert/strict";
import * as M from "../mods/ks-chat/model.js";

const test = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; } };

test("placeholders fill, unknown values are listed, unknown names stay", () => {
  assert.deepEqual(M.fill("PR for {branch} {pr} {x}", { branch: "search-filters" }), { text: "PR for search-filters {pr} {x}", missing: ["pr"] });
  assert.deepEqual(M.usedPlaceholders("{branch} {pr} {branch} {nope}"), ["branch", "pr"]);
});

test("an issue id comes out of a branch name", () => {
  assert.equal(M.ticketOf("sam/web-42-search-filters"), "WEB-42");
  assert.equal(M.ticketOf("search-filters"), null);
});

test("queue: empty text is skipped, reorder moves one place", () => {
  let a = M.emptyAgent();
  a = M.enqueue(a, "one", "typed"); a = M.enqueue(a, "two", "typed"); a = M.enqueue(a, "  ", "typed");
  assert.equal(a.queue.length, 2);
  a = M.move(a, a.queue[1].id, -1);
  assert.equal(a.queue[0].text, "two");
});

test("one message per idle: it waits for the turn it started", () => {
  let a = M.enqueue(M.enqueue(M.emptyAgent(), "one", "typed"), "two", "typed");
  let s = M.step(a, "working", 0);
  assert.equal(s.send, null); assert.equal(s.why, "working");
  s = M.step(a, "idle", 0);
  assert.equal(s.send.text, "one");
  a = M.sent(s.agent, { id: s.send.id, text: "one", from: "queue", at: 1000 });
  assert.equal(a.queue.length, 1); assert.equal(a.history.length, 1);
  s = M.step(a, "idle", 2000);
  assert.equal(s.send, null);                       // still idle: the agent hasn't taken it up yet
  s = M.step(s.agent, "working", 3000);
  assert.ok(s.agent.waiting.sawWork);
  s = M.step(s.agent, "done", 4000);                // done counts as idle
  assert.equal(s.send.text, "two");
});

test("an agent that never shows it worked frees the queue after QUIET_MS", () => {
  const b = M.sent(M.enqueue(M.emptyAgent(), "x", "t"), { text: "y", at: 0 });
  assert.equal(M.step(b, "idle", 1000).send, null);
  assert.equal(M.step(b, "idle", M.QUIET_MS + 1).send.text, "x");
});

test("held: needs you, paused, stuck (retried after RETRY_MS)", () => {
  assert.equal(M.step(M.enqueue(M.emptyAgent(), "x"), "blocked", 0).why, "needs you");
  assert.equal(M.step(M.enqueue(M.emptyAgent(false), "x"), "idle", 0).why, "paused");
  const st = M.markStuck(M.enqueue(M.emptyAgent(), "x"), null, "no", 0);
  const stuck = { ...st, queue: st.queue.map((q) => ({ ...q, stuck: "no", stuckAt: 0 })) };
  assert.equal(M.step(stuck, "idle", 1000).why, "stuck");
  assert.equal(M.step(stuck, "idle", M.RETRY_MS + 1).send.text, "x");
});

test("Enter sends now, or queues behind waiting messages, on a dialog, or with auto-send off", () => {
  const empty = M.emptyAgent();
  for (const s of ["idle", "done", "working"]) assert.equal(M.enterQueues(empty, s), false);
  assert.equal(M.enterQueues(M.enqueue(empty, "x"), "working"), true);
  assert.equal(M.enterQueues(M.enqueue(empty, "x"), "idle"), true);
  assert.equal(M.enterQueues(empty, "blocked"), true);
  assert.equal(M.enterQueues(M.emptyAgent(false), "idle"), true);
});

test("history is capped", () => {
  let a = M.emptyAgent();
  for (let i = 0; i < 5; i++) a = M.sent(a, { text: `m${i}`, at: i }, 3);
  assert.deepEqual(a.history.map((h) => h.text), ["m2", "m3", "m4"]);
});

test("pictures stay with their queued message", () => {
  let a = M.enqueue(M.emptyAgent(), "", "typed", [{ id: "i1", rel: "data/x.png" }, { id: "i2", rel: "data/y.png" }]);
  assert.equal(a.queue.length, 1);                  // pictures alone are a message
  a = M.dropImage(a, a.queue[0].id, "i1");
  assert.deepEqual(a.queue[0].images.map((i) => i.id), ["i2"]);
});

test("presets: two pins at most, the oldest gives way; add, edit, move, remove", () => {
  let p = M.togglePin(M.DEFAULT_PRESETS, "p-ci");
  assert.equal(p.filter((x) => x.pinned).length, 2);
  assert.ok(p.find((x) => x.id === "p-ci").pinned);
  assert.ok(!p.find((x) => x.id === "p-tests").pinned);
  p = M.addPreset(p, "", "Look at the failing test first");
  const added = p[p.length - 1];
  assert.equal(added.name, "Look at the");
  p = M.updatePreset(p, added.id, "Failing test", "Fix the failing test first");
  assert.equal(p[p.length - 1].text, "Fix the failing test first");
  p = M.movePreset(p, added.id, -1);
  assert.equal(p[p.length - 2].id, added.id);
  assert.equal(M.removePreset(p, added.id).length, p.length - 1);
});

test("records: saved drawers are ignored, missing agents start empty", () => {
  const d = M.withAgent({ agents: { t7: { queue: [], history: [], drawers: { history: true } } } }, "t7", (x) => M.enqueue(x, "hi", "typed"));
  assert.equal(M.agentOf(d, "t7").queue[0].text, "hi");
  assert.equal(M.agentOf(d, "t7").drawers, undefined);
  assert.equal(M.agentOf(d, "t9").queue.length, 0);
});
