// The task board's archive (mods/ks-tabs/archive-rules.js) and `ks-task archived` / `restore`. Run with scripts/test.sh.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { claimed, sweep, expire, orphanFiles, DAY, GRACE } from "../mods/ks-tabs/archive-rules.js";

const test = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; } };
const open = [{ id: "s1", roots: ["~/code/acme/backend", "~/code/worktrees/backend/search-filters"] }, { id: "s2", roots: ["~/code/acme/web"] }];
const T = (id, f = {}) => ({ id, title: id, column: "todo", order: 1, ...f });

test("a task in an open space, or under an open space's folder or worktree, is claimed", () => {
  assert.equal(claimed(T("a", { space: "s2" }), open), true);
  assert.equal(claimed(T("a", { space: "gone", folder: "~/code/acme/backend/app" }), open), true);
  assert.equal(claimed(T("a", { space: "gone", folder: "~/code/worktrees/backend/search-filters" }), open), true);
});

test("a task whose space closed and whose folder no space holds is not claimed", () => {
  assert.equal(claimed(T("a", { space: "gone", folder: "~/code/acme/backend-old" }), open), false);
  assert.equal(claimed(T("a", { space: "gone", folder: null }), open), false);
});

test("a task tied to no space is never archived", () => {
  assert.equal(claimed(T("a", { space: null, folder: "~/code/elsewhere" }), open), true);
});

test("an unclaimed task is marked first, and archived only after a day", () => {
  const board = { tasks: [T("a", { space: "gone" }), T("b", { space: "s1" })] };
  let r = sweep(board, open, 1000);
  assert.equal(r.changed, true);
  assert.equal(r.archive.length, 0);
  assert.equal(board.tasks[0].unclaimedSince, 1000);
  r = sweep(board, open, 1000 + GRACE - 1);
  assert.equal(r.archive.length, 0);
  r = sweep(board, open, 1000 + GRACE);
  assert.deepEqual(r.archive.map((x) => x.id), ["a"]);
  assert.equal(r.archive[0].archivedAt, 1000 + GRACE);
  assert.deepEqual(board.tasks.map((x) => x.id), ["b"]);
});

test("a space opened again within the day clears the mark", () => {
  const board = { tasks: [T("a", { space: "s9", folder: "~/code/acme/web" })] };
  sweep(board, [{ id: "s1", roots: [] }], 0);
  assert.equal(board.tasks[0].unclaimedSince, 0);
  const r = sweep(board, open, GRACE * 2);
  assert.equal(r.archive.length, 0);
  assert.equal(board.tasks[0].unclaimedSince, undefined);
});

test("subtasks go with their parent and are never archived alone", () => {
  const board = { tasks: [T("p", { space: "gone", unclaimedSince: 0 }), T("c", { parent: "p", space: "gone" }), T("q", { space: "s1" }), T("d", { parent: "q", space: "gone" })] };
  const r = sweep(board, open, GRACE);
  assert.deepEqual(r.archive.map((x) => x.id).sort(), ["c", "p"]);
  assert.deepEqual(board.tasks.map((x) => x.id), ["q", "d"]);
});

test("nothing changes when nothing is unclaimed", () => {
  const board = { tasks: [T("b", { space: "s1" })] };
  assert.deepEqual(sweep(board, open, 5), { changed: false, archive: [] });
});

test("archived tasks are deleted after the days set, never with 0", () => {
  const now = 100 * DAY, old = [T("x", { archivedAt: now - 31 * DAY }), T("y", { archivedAt: now - 2 * DAY })];
  let r = expire(old, [], 30, now);
  assert.deepEqual(r.kept.map((x) => x.id), ["y"]);
  assert.deepEqual(r.dropped.map((x) => x.id), ["x"]);
  r = expire(old, [], 0, now);
  assert.equal(r.kept.length, 2);
  assert.equal(r.dropped.length, 0);
});

test("a task archived again replaces its older copy", () => {
  const r = expire([T("x", { archivedAt: 1, title: "old" })], [T("x", { archivedAt: 50, title: "new" })], 30, 60);
  assert.deepEqual(r.kept.map((x) => x.title), ["new"]);
});

test("only attachment files nothing else uses are deleted", () => {
  const a = (rel) => ({ attachments: [{ rel }] });
  const files = orphanFiles([T("x", a("data/ks-attach/1-a.png")), T("y", a("data/ks-attach/2-b.png")), T("z", a("../../etc/passwd"))], [T("k", a("data/ks-attach/2-b.png"))]);
  assert.deepEqual(files, ["data/ks-attach/1-a.png"]);
});

test("ks-task archived lists the archive and restore brings a task back with its subtasks", () => {
  const app = mkdtempSync(join(tmpdir(), "ks-archive-")), data = join(app, "data"), cli = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "ks-task");
  try {
    execFileSync("mkdir", ["-p", data]);
    writeFileSync(join(data, "ks-tasks.json"), JSON.stringify({ columns: [{ id: "todo", name: "To do" }, { id: "done", name: "Done" }], tasks: [T("t1")] }));
    writeFileSync(join(data, "ks-tasks.archive.json"), JSON.stringify({ tasks: [T("tarch1", { space: "gone", archivedAt: 5, title: "Search filters" }), T("tsub", { parent: "tarch1", archivedAt: 5 }), T("tother", { archivedAt: 5, column: "gone-col" })] }));
    const env = { ...process.env, HERDR_APP_HOME: app, PATH: "/usr/bin:/bin" };
    const list = execFileSync("python3", [cli, "archived", "search"], { env, encoding: "utf8" });
    assert.match(list, /tarch1/);
    assert.doesNotMatch(list, /tother|tsub/);
    execFileSync("python3", [cli, "restore", "tarch"], { env, encoding: "utf8" });
    const board = JSON.parse(readFileSync(join(data, "ks-tasks.json"), "utf8")), arch = JSON.parse(readFileSync(join(data, "ks-tasks.archive.json"), "utf8"));
    assert.deepEqual(board.tasks.map((x) => x.id).sort(), ["t1", "tarch1", "tsub"]);
    const back = board.tasks.find((x) => x.id === "tarch1");
    assert.equal(back.space, null);
    assert.equal(back.archivedAt, undefined);
    assert.deepEqual(arch.tasks.map((x) => x.id), ["tother"]);
    execFileSync("python3", [cli, "restore", "tother"], { env, encoding: "utf8" });
    assert.equal(JSON.parse(readFileSync(join(data, "ks-tasks.json"), "utf8")).tasks.find((x) => x.id === "tother").column, "todo");
  } finally { rmSync(app, { recursive: true, force: true }); }
});
