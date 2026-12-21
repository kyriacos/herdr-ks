// Which tasks the board archives, and which archived tasks are deleted for good (./archive.js does the reading and
// writing). Plain functions of the data, so tests/ks-tasks-archive.test.mjs runs them in node.
//
// A task is archived when the space it was made in has closed and no open space picks it up instead: none is that
// space, and no open space's folder (or a worktree of it) holds the task's folder. That is a task Here never shows
// again. It has to stay that way for a day first (`unclaimedSince`), so reopening the space, or Herdr restarting,
// doesn't take anything off the board. Tasks tied to no space (Anywhere, or one brought back from the archive) are
// never archived. A subtask goes with its parent, never alone.

export const DAY = 86400000;
export const GRACE = DAY;

const norm = (r) => String(r ?? "").toLowerCase().replace(/\/+$/, "");
const holds = (root, f) => f === root || f.startsWith(root + "/");

// open: [{ id, roots: [folder, ...worktree roots] }], the home folder already left out.
export function claimed(task, open) {
  if (!task.space) return true;
  if (open.some((s) => s.id === task.space)) return true;
  const f = norm(task.folder);
  return Boolean(f) && open.some((s) => s.roots.map(norm).filter(Boolean).some((r) => holds(r, f)));
}

// One sweep of the board. Returns what changed: { changed, archive: tasks to move out (with `archivedAt`) }.
// `board` is changed in place: `unclaimedSince` set or cleared, archived tasks taken out.
export function sweep(board, open, now) {
  let changed = false;
  const out = new Set();
  for (const x of board.tasks) {
    if (x.parent) continue;
    if (claimed(x, open)) { if (x.unclaimedSince != null) { delete x.unclaimedSince; changed = true; } continue; }
    if (x.unclaimedSince == null) { x.unclaimedSince = now; changed = true; continue; }
    if (now - x.unclaimedSince >= GRACE) out.add(x.id);
  }
  const archive = board.tasks.filter((x) => out.has(x.id) || out.has(x.parent)).map((x) => ({ ...x, archivedAt: now }));
  if (archive.length) { board.tasks = board.tasks.filter((x) => !out.has(x.id) && !out.has(x.parent)); changed = true; }
  return { changed, archive };
}

// The archive after adding `fresh` (a task archived again replaces its older copy) and dropping what was archived
// more than `days` days ago (0: kept for good). `dropped`: the tasks deleted, for their attachments.
export function expire(archived, fresh, days, now) {
  const ids = new Set(fresh.map((x) => x.id));
  const all = [...archived.filter((x) => !ids.has(x.id)), ...fresh];
  if (!(days > 0)) return { kept: all, dropped: [] };
  const cut = now - days * DAY;
  return { kept: all.filter((x) => (x.archivedAt ?? now) > cut), dropped: all.filter((x) => (x.archivedAt ?? now) <= cut) };
}

// Attachment files of the dropped tasks that nothing kept still uses (a task brought back keeps its files).
export function orphanFiles(dropped, keep) {
  const used = new Set(keep.flatMap((x) => (x.attachments ?? []).map((a) => a.rel)));
  return [...new Set(dropped.flatMap((x) => (x.attachments ?? []).map((a) => a.rel)))].filter((r) => r && !used.has(r) && r.startsWith("data/ks-attach/") && !r.includes(".."));
}
