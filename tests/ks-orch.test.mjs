// ks-orch's model (mods/ks-orch/model.js): Claude Code subagents read from disk. Run with scripts/test.sh.
import assert from "node:assert/strict";
import * as M from "../mods/ks-orch/model.js";

const test = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; } };
const now = 1_000_000_000_000;
const line = (secs, id, meta) => `${secs}\t${id}\t${JSON.stringify(meta)}`;

test("project folder is the cwd with dashes", () => {
  assert.equal(M.projectDir("/home/sam/code/acme.web"), "-home-sam-code-acme-web");
});

test("subagents: finished, working while writing, stopped when quiet", () => {
  const out = ["DIR\t/x", line(now / 1000 - 5, "agent-a", { description: "Fix search-filters", agentType: "general-purpose" }),
    line(now / 1000 - 600, "agent-b", { description: "Explore backend", agentType: "Explore" }),
    line(now / 1000 - 600, "agent-c", { description: "Review web", finished: true }), "garbage"].join("\n");
  const s = M.parseSubs(out, "/x", now);
  assert.deepEqual(s.map((x) => [x.id, x.status]), [["agent-a", "working"], ["agent-b", "stopped"], ["agent-c", "finished"]]);
  assert.equal(s[0].file, "/x/agent-a.jsonl");
  assert.equal(s[0].name, "Fix search-filters");
});

test("subagents hang under their agent in the tree", () => {
  const sub = { id: "agent-a", name: "Fix search-filters", type: "general-purpose", status: "working" };
  const m = M.buildModel({ lead: "t1", agents: [{ address: "t1", status: "working" }], terminals: [{ address: "t1" }], subs: { t1: [sub] } });
  const kid = m.lead.children[0];
  assert.equal(kid.address, "t1~agent-a");
  assert.equal(kid.kind, "subagent");
  assert.equal(kid.agent, false);
  assert.equal(m.nodes.get("t1~agent-a"), kid);
  assert.ok(!m.agents.includes(kid), "a subagent is not something you can write to");
});

test("transcript lines: what it said and the tools it ran", () => {
  const j = [
    "{cut-off",
    JSON.stringify({ message: { role: "user", content: "Look at app/domain/scheduling" } }),
    JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "Reading it now.\n\nOne moment." }, { type: "tool_use", name: "Bash", input: { command: "ls app", description: "List the app folder" } }] } }),
    JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", content: "x" }] } }),
  ].join("\n");
  assert.deepEqual(M.transcriptLines(j), ["› Look at app/domain/scheduling", "Reading it now.", "One moment.", "→ Bash: List the app folder"]);
});
