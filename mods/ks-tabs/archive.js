// The task board's archive (rules in ./archive-rules.js). Tasks whose space is gone for good move from
// <app home>/data/ks-tasks.json to data/ks-tasks.archive.json ({ tasks: [{ ...task, archivedAt }] }); what has been
// there longer than "Keep archived tasks" (settings, `archiveDays`, 30 by default) is deleted with its attachments.
// `ks-task archived` lists the archive and `ks-task restore ID` brings a task back. The tab bar runs it, as it is
// always loaded: 2 minutes after start (spaces and their worktrees known by then) and every hour.
import { exec, appHome, home, spaces, shared, setShared } from "herdr";
import { pref } from "./lib/prefs.js";
import { sweep, expire, orphanFiles } from "./archive-rules.js";

const FILE = () => `${appHome()}/data/ks-tasks.json`;
const ARCHIVE = () => `${appHome()}/data/ks-tasks.archive.json`;

async function read(path) {
  const r = await exec("cat", [path]).catch(() => null);
  if (!r) return null;
  if (r.code !== 0 || !r.stdout.trim()) return {}; // not there yet
  try { return JSON.parse(r.stdout); } catch { return null; } // unreadable: leave it alone
}
async function write(path, value) {
  const r = await exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" > "$1.tmp" && mv "$1.tmp" "$1"', "sh", path, JSON.stringify(value, null, 1)]).catch(() => null);
  return r?.code === 0;
}

// The open spaces, each with its folder and the worktrees its agents work in (shared "ks.session", from ks-tabs).
function openSpaces() {
  const h = String(home() ?? "").toLowerCase().replace(/\/+$/, ""), sessions = shared("ks.session") ?? {};
  return spaces().map((s) => ({ id: s.id, roots: [s.folder, ...(sessions[s.id] ?? []).map((r) => r.root)].filter((r) => r && r.toLowerCase().replace(/\/+$/, "") !== h) }));
}

let running = false;
export async function tidyTasks() {
  if (running) return;
  running = true;
  try {
    const open = openSpaces();
    if (!open.length) return; // spaces not known yet: everything would look closed
    const board = await read(FILE()), old = await read(ARCHIVE());
    if (!board?.tasks || !old) return;
    const now = Date.now(), { changed, archive } = sweep(board, open, now);
    const { kept, dropped } = expire(old.tasks ?? [], archive, pref("archiveDays") ?? 30, now);
    // The archive first: a task is never only in neither file.
    if (archive.length || dropped.length) { if (!(await write(ARCHIVE(), { tasks: kept }))) return; }
    if (changed) { await write(FILE(), board); setShared("ks-tasks.rev", now); }
    const files = orphanFiles(dropped, [...kept, ...board.tasks]);
    if (files.length) await exec("rm", ["-f", ...files.map((r) => `${appHome()}/${r}`)]).catch(() => null);
    if (archive.length || dropped.length) console.log(`ks-tabs: archived ${archive.length} task(s), deleted ${dropped.length} archived`);
  } finally { running = false; }
}
