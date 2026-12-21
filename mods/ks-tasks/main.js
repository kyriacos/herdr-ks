// Tasks: a kanban board and a Today list, in the side panel (cmd-shift-k, the tab bar's Tasks) and, larger, in a
// window of its own (⤢, or B in the panel). One mod, three faces, picked by its props:
//   - the panel (no props): Today / Board;
//   - the board window ({ board: true }): the same, full size;
//   - a task ({ task: id }): a dialog with its title, description, column, Today, attachments and comments.
//
// Agents add tasks with bin/ks-task (the ks-tasks skill): they arrive proposed, at the top of Today, to accept
// (✓, a) or dismiss (✕, x); the tab bar's Tasks button counts them.
// Undo / redo (u / U, cmd-z / cmd-shift-z, ↶ ↷): every change made here, back to when the panel opened.
// Board: columns you add, rename, reorder and delete; drag a card onto another column (or between two cards), or
// H / L (move to the column left / right), J / K (up / down in its column).
// New: n opens the add box under the selected task, N at the end of its list; Enter saves and selects the new
// task (the next Enter opens it). A task's window opens on its description; Tab / shift-Tab go round all of it.
// Today: what you mean to do today, then the backlog (everything else not done). t (or the card's ☀) moves a task
// between the two; dragging works here too. A task in the board's last column counts as done and leaves both lists.
// Work (./work.js): a task an agent started (ks-task start) shows that agent's status on its card (● working, needs
// you, waiting for you), and its PRs, Linear issues and branch; its window has Focus agent and the agent's screen.
// Attachments (lib/attach.js): drop files from Finder onto a card (that task), onto a column or a list (a new task),
// or onto a task's dialog; the dialog also picks files and pastes a copied picture.
//
// Stored in <app home>/data/ks-tasks.json ({ columns: [{ id, name }], tasks: [{ id, title, body, column, today,
// order, space, spaceName, folder, created, updated, doneAt, comments: [{ id, text, at }], attachments: [...],
// worker: { terminal, folder, branch, at }, links: [{ url, kind: "pr" | "linear" | "link", label }] }] }).
// Every change reads the file, applies itself and writes it back (so the panel, the window and a task's dialog never
// undo each other), then bumps shared "ks-tasks.rev" so the other copies read it again at once.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, ScrollHandle, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { segment } from "./lib/segment.js";
import { exec, appHome, home, spaces, agents, theme, settings, props, openOverlay, closeOverlay, shared, setShared, nextCommand, run, notify } from "herdr";
import { pickAgent, agentChoices } from "./lib/comments.js";
import { trackActive, takeRequest, raiseStrip, claim, backToPanel } from "./lib/windows.js";
import { resizable } from "./lib/panelwin.js";
import { pref } from "./lib/prefs.js";
import { dimmed } from "./lib/focus.js";
import { spaceName } from "./lib/spacenames.js";
import { takeFocus, watchFocus, focusedNow, leave, toStrip } from "./lib/panelkeys.js";
import { addPaths, pickAndAdd, pasteImage, attachRow, dropFiles, onPasteImage } from "./lib/attach.js";
import { openLinear as openIssue, copyLinear } from "./lib/linear.js";
import { agentOf, agentName, STATUS, linearOf, worktreeOf, tilde, prsOf, prTone, prState, screen, subagentsOf, subagentsFor, rev as workRev } from "./work.js";
import { alpha } from "./lib/color.js";
import { reference, askAgent as askAddress, setTarget } from "./lib/taskdrop.js";

const FILE = () => `${appHome()}/data/ks-tasks.json`;
const REV = "ks-tasks.rev";
const BOARD = "ks-tasks-board"; // the board window's overlay key
const SIZE = "ks-tasks.boardSize"; // its last size (px), shared so the sidebar's Tasks opens it the same
const TASK_SIZE = "ks-tasks.taskSize"; // a task window's last size (px): every task opens at it
// A task window is never smaller than this (px), so the fields aren't crammed.
export const TASK_MIN = { width: 820, height: 760 };
export const taskSize = (s) => ({ width: Math.max(TASK_MIN.width, s?.width ?? 880), height: Math.max(TASK_MIN.height, s?.height ?? 820) });
// A task's window: resizable by its corners (ks-resize reopens it under the same key), at the last size used.
// Centred every time: Herdr would put it back where it was last, and a window in a corner can't be made bigger
// (a corner drag follows the pointer only inside the app).
export function openTaskWindow(id) {
  const { width, height } = taskSize(shared(TASK_SIZE));
  let at;
  try { const v = window.viewport_size(), z = settings().zoom || 1; at = { x: Math.max(0, Math.round((v.width - width * z) / 2)), y: Math.max(0, Math.round((v.height - height * z) / 2)) }; } catch {}
  openOverlay({ mod: "ks-tasks", kind: "window", key: `ks-task-${id}`, width, height, ...(at ? { at } : {}), props: { task: id, opened: Date.now() } });
}
const SEEN = "ks-tasks.windowsSeen"; // task id → the props.opened its window last opened with
const COLUMNS = [{ id: "backlog", name: "Backlog" }, { id: "todo", name: "To do" }, { id: "doing", name: "Doing" }, { id: "done", name: "Done" }];
const norm = (r) => String(r ?? "").toLowerCase().replace(/\/+$/, "");
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k) ?? "null") ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const uid = (p) => `${p}${Date.now().toString(36)}${Math.round(Math.random() * 1e5).toString(36)}`;
const ago = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  const d = new Date(ms);
  return `${d.getDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]}`;
};
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

async function readAll() {
  const r = await exec("cat", [FILE()]).catch(() => null);
  if (!r || r.code !== 0 || !r.stdout.trim()) return { columns: COLUMNS.map((c) => ({ ...c })), tasks: [] };
  try { const d = JSON.parse(r.stdout); return { columns: d.columns?.length ? d.columns : COLUMNS.map((c) => ({ ...c })), tasks: d.tasks ?? [] }; } catch { return null; }
}
async function writeAll(d) {
  const body = JSON.stringify({ columns: d.columns, tasks: d.tasks }, null, 1);
  await exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" > "$1.tmp" && mv "$1.tmp" "$1"', "sh", FILE(), body]).catch(() => null);
}

// The changes, as functions of the data (applied to the view's copy at once, then to the file's).
const find = (d, id) => d.tasks.find((x) => x.id === id);
const doneCol = (d) => d.columns[d.columns.length - 1]?.id;
// A column draws this many cards, then a "Show more" button: drawing every card of a long Done column at once
// runs past the script's time for one render, and Herdr shows "This view could not be re-rendered" instead.
const SHOW = 30;
const inCol = (d, col) => d.tasks.filter((x) => x.column === col).sort((a, b) => a.order - b.order);
// An order between the task before `before` and `before` (end of the list when null).
function orderAt(list, before, skip) {
  const l = list.filter((x) => x.id !== skip), i = before ? l.findIndex((x) => x.id === before) : -1;
  if (i < 0) return (l.length ? l[l.length - 1].order : 0) + 1;
  return i === 0 ? l[0].order - 1 : (l[i - 1].order + l[i].order) / 2;
}
// A task's history ({ at, by, text }): what happened to it and who did it, shown with its comments as one timeline
// in its window. "you" for changes made here; ks-task writes the agent's name. The same thing again by the same
// person within a few minutes (typing a description, say) updates the last entry instead of adding one.
const COLNAME = (d, id) => d.columns.find((c) => c.id === id)?.name ?? "a deleted column";
function log(x, text, by = "you") {
  const h = (x.history ??= []), last = h[h.length - 1], now = Date.now();
  if (last && last.text === text && last.by === by && now - last.at < 5 * 60000) last.at = now;
  else h.push({ at: now, by, text });
  if (h.length > 300) h.splice(0, h.length - 300);
}
const ops = {
  create: (task) => (d) => { if (!find(d, task.id)) { if (!task.history?.length) log(task, "Created", task.by || "you"); d.tasks.push(task); } },
  patch: (id, fields) => (d) => {
    const x = find(d, id); if (!x) return;
    if ("title" in fields && fields.title !== x.title) log(x, "Renamed");
    if ("body" in fields && fields.body !== x.body) log(x, "Edited the description");
    // A done task is off Today and stays off (and changing it never takes it out of Done).
    const done = (fields.column ?? x.column) === doneCol(d);
    if (done && "today" in fields) { fields = { ...fields }; delete fields.today; if (fields.column && x.today) fields.today = false; }
    if ("today" in fields && Boolean(fields.today) !== Boolean(x.today)) log(x, fields.today ? "Added to today" : "Taken off today");
    if ("proposed" in fields && x.proposed && !fields.proposed) log(x, "Accepted");
    Object.assign(x, fields, { updated: Date.now() });
  },
  move: (id, col, before) => (d) => {
    const x = find(d, id); if (!x || !d.columns.some((c) => c.id === col)) return;
    x.order = orderAt(inCol(d, col), before, id);
    if (x.column !== col) { log(x, `Moved from ${COLNAME(d, x.column)} to ${COLNAME(d, col)}`); x.column = col; x.doneAt = col === doneCol(d) ? Date.now() : null; }
    if (col === doneCol(d)) x.today = false; // done: off Today
    x.updated = Date.now();
  },
  // Today / backlog: `today` on or off, placed before `before` in that list.
  plan: (id, today, before, list) => (d) => {
    const x = find(d, id); if (!x || x.column === doneCol(d)) return; // a done task has no Today, and stays done
    // A proposed task dragged into Today or Backlog: that's accepting it.
    if (x.proposed) { log(x, "Accepted"); x.proposed = false; }
    if (Boolean(x.today) !== Boolean(today)) log(x, today ? "Added to today" : "Taken off today");
    x.today = today; x.order = orderAt(list.map((y) => find(d, y.id) ?? y), before, id);
    x.updated = Date.now();
  },
  remove: (id) => (d) => { d.tasks = d.tasks.filter((x) => x.id !== id && x.parent !== id); }, // its subtasks go with it
  // A subtask: a task with `parent`, where its parent's work is (space, folder), at the end of its siblings.
  addSub: (parentId, task) => (d) => {
    const p = find(d, parentId); if (!p || find(d, task.id)) return;
    const sibs = d.tasks.filter((x) => x.parent === parentId);
    Object.assign(task, { parent: parentId, space: p.space ?? null, spaceName: p.spaceName ?? "", folder: p.folder ?? "", order: (sibs.length ? Math.max(...sibs.map((x) => x.order ?? 0)) : 0) + 1 });
    log(task, "Created"); log(p, `Added subtask "${task.title}"`); d.tasks.push(task); p.updated = Date.now();
  },
  // A subtask ticked (to the last column) or unticked (back to the first).
  tick: (id, on) => (d) => {
    const x = find(d, id); if (!x) return;
    const to = on ? doneCol(d) : d.columns[0]?.id;
    if (!to || x.column === to) return;
    log(x, `Moved from ${COLNAME(d, x.column)} to ${COLNAME(d, to)}`); x.column = to; x.doneAt = on ? Date.now() : null; if (on) x.today = false; x.updated = Date.now();
  },
  attach: (id, list) => (d) => {
    const x = find(d, id); if (!x) return;
    const added = list.filter((a) => !(x.attachments ?? []).some((b) => b.id === a.id));
    if (!added.length) return;
    x.attachments = [...(x.attachments ?? []), ...added]; x.updated = Date.now();
    log(x, `Attached ${added.map((a) => a.name).join(", ")}`);
  },
  unattach: (id, aid) => (d) => { const x = find(d, id); if (!x) return; const a = (x.attachments ?? []).find((y) => y.id === aid); if (a) log(x, `Removed ${a.name}`); x.attachments = (x.attachments ?? []).filter((y) => y.id !== aid); },
  comment: (id, c) => (d) => { const x = find(d, id); if (x && !(x.comments ?? []).some((y) => y.id === c.id)) { x.comments = [...(x.comments ?? []), c]; x.updated = Date.now(); } },
  uncomment: (id, cid) => (d) => { const x = find(d, id); if (!x) return; if ((x.comments ?? []).some((c) => c.id === cid)) log(x, "Deleted a comment"); x.comments = (x.comments ?? []).filter((c) => c.id !== cid); },
  addColumn: (col) => (d) => { if (!d.columns.some((c) => c.id === col.id)) d.columns.push(col); },
  renameColumn: (id, name) => (d) => { const c = d.columns.find((x) => x.id === id); if (c) c.name = name; },
  shiftColumn: (id, by) => (d) => {
    const i = d.columns.findIndex((x) => x.id === id), j = i + by;
    if (i < 0 || j < 0 || j >= d.columns.length) return;
    [d.columns[i], d.columns[j]] = [d.columns[j], d.columns[i]];
  },
  // A column with tasks gives them to the first other column.
  removeColumn: (id) => (d) => {
    if (d.columns.length < 2) return;
    d.columns = d.columns.filter((x) => x.id !== id);
    for (const x of d.tasks) if (x.column === id) { log(x, `Moved to ${d.columns[0].name} (its column was deleted)`); x.column = d.columns[0].id; }
  },
};

// What each change is called in the undo / redo messages.
const LABELS = { create: "add", patch: "edit", move: "move", plan: "today", remove: "delete", attach: "attach", unattach: "remove attachment",
  comment: "comment", uncomment: "delete comment", addColumn: "add column", renameColumn: "rename column", shiftColumn: "move column", removeColumn: "delete column" };
for (const [k, f] of Object.entries(ops)) ops[k] = (...a) => Object.assign(f(...a), { label: LABELS[k] });
const clone = (x) => JSON.parse(JSON.stringify(x));
// Undo / redo: a step keeps the tasks it changed (before and after; null = didn't exist) and the columns if they
// changed. Going back or forward puts just those back, on the file as it is now, so nothing else written meanwhile
// (a comment in a task's window, say) is lost.
const putBack = (step, side) => Object.assign((d) => {
  for (const [id, pair] of Object.entries(step.tasks)) {
    const v = pair[side], i = d.tasks.findIndex((x) => x.id === id);
    if (v === null) { if (i >= 0) d.tasks.splice(i, 1); }
    else if (i >= 0) d.tasks[i] = clone(v); else d.tasks.push(clone(v));
  }
  if (step.cols) d.columns = clone(step.cols[side]);
}, { label: step.label });

// ---------- a card's right-click menu ----------
// A task's reference, for an agent: its id and title, and how to read the rest (the ks-tasks skill knows ks-task).
export { reference };
const MENU_ROW = 30;
function openMenu(task) {
  const n = menuRows({ id: task.id, title: task.title, space: task.space }).length;
  openOverlay({ mod: "ks-tasks", kind: "popup", width: 300, height: n * MENU_ROW + 22, props: { menu: { id: task.id, title: task.title, space: task.space } } });
}
// "Ask <agent>": the task's space's agent first (else the shown one, else the latest), then up to three others.
// Picking one shows that agent and pastes the reference into its prompt, not sent: you add what to talk about.
function menuRows(m) {
  const first = pickAgent(null, m.space), others = agentChoices().filter((a) => a.address !== first?.address).slice(0, 3);
  return [
    // target: what the sidebar rings while this row is under the pointer (or chosen with the keys).
    ...[first, ...others].filter(Boolean).map((a, i) => ({ label: `${i ? "Ask" : "Ask about it:"} ${a.title}`, act: (cx) => askAgent(m, a, cx), sep: false, agent: true,
      target: { agent: a.address, space: agents().find((y) => y.address === a.address)?.space ?? null } })),
    { label: "Copy reference", act: (cx) => { cx.write_to_clipboard(reference(m)); notify({ title: "Task reference copied", body: reference(m).trim(), level: "info", timeout: 2500 }); }, sep: true },
    { label: "Open", act: () => openTaskWindow(m.id) },
  ];
}
function focusAgent(a) {
  run("agent.focus", { terminal: a.address });
  run("pane.focus", { terminal: a.address });
}
// A Linear id: opens its link when it has one, else copies the id.
const openLinear = (l, cx) => openIssue(l.id, l.url, cx);

const askAgent = (m, a, cx) => askAddress(m, a.address, cx);

export default class Tasks extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.data = { columns: COLUMNS.map((c) => ({ ...c })), tasks: [] }; this.loaded = false;
    this.chain = Promise.resolve(); this.rev = shared(REV) ?? 0;
    this.handle = cx.focus_handle();
    // Agents' statuses and PRs looked up in the background change what cards show: redraw when they do.
    this.workSig = "";
    cx.timer.every(2000, (cx) => {
      // Subagents of the agents on open tasks: looked at again every 10 s (subagentsOf caches).
      const last = doneCol(this.data);
      for (const x of this.data.tasks) if (x.column !== last) { const a = agentOf(x); if (a) subagentsOf(a); }
      const sig = `${workRev()}|${agents().map((a) => `${a.address}:${a.status}`).join(",")}`;
      if (sig !== this.workSig) { this.workSig = sig; cx.notify(); }
    });
    this.taskId = p.task ?? null; this.board = Boolean(p.board); this.menu = p.menu ?? null;
    if (this.menu) { this.at = 0; this.handle.focus(); return; } // a card's right-click menu: needs no data
    if (this.taskId) this.initTask(cx); else this.initList(cx);
    this.reload(cx);
    cx.timer.every(3000, (cx) => { if (!this.busy) this.reload(cx); });
  }

  reload(cx) {
    cx.spawn(async (cx) => {
      const d = await readAll();
      if (!d) { this.error = "ks-tasks.json couldn't be read; nothing is written until it's fixed"; cx.notify(); return; }
      if (this.busy) return;
      this.data = d; this.loaded = true; this.error = null;
      if (this.taskId) this.syncTask();
      cx.notify();
    });
  }
  // One change: on this copy now, then on the file (read fresh, so nothing another copy wrote is lost).
  apply(op, cx, record = true) {
    if (this.error) return;
    const before = this.history && record ? clone(this.data) : null;
    op(this.data);
    if (before) this.record(before, this.data, op.label ?? "change");
    cx.notify();
    this.busy = true;
    this.chain = this.chain.then(async () => {
      const d = await readAll();
      if (!d) return;
      op(d); await writeAll(d);
      this.rev = Date.now(); setShared(REV, this.rev);
    }).catch(() => null).finally(() => { this.busy = false; });
    return this.chain;
  }
  record(before, after, label) {
    const b = new Map(before.tasks.map((x) => [x.id, x])), a = new Map(after.tasks.map((x) => [x.id, x])), tasks = {};
    for (const id of new Set([...b.keys(), ...a.keys()])) {
      const x = b.get(id) ?? null, y = a.has(id) ? clone(a.get(id)) : null;
      if (JSON.stringify(x) !== JSON.stringify(y)) tasks[id] = [x, y];
    }
    const cols = JSON.stringify(before.columns) !== JSON.stringify(after.columns) ? [before.columns, clone(after.columns)] : null;
    if (!Object.keys(tasks).length && !cols) return;
    this.history.push({ tasks, cols, label }); if (this.history.length > 200) this.history.shift();
    this.future = [];
  }
  step(back, cx) {
    const from = back ? this.history : this.future, to = back ? this.future : this.history, s = from.pop();
    if (!s) { this.say(back ? "Nothing to undo" : "Nothing to redo", null, cx); return; }
    this.apply(putBack(s, back ? 0 : 1), cx, false);
    to.push(s);
    this.say(`${back ? "Undid" : "Redid"} ${s.label}`, back ? "redo" : "undo", cx);
  }
  // A short message under the header, with Undo or Redo next to it.
  say(text, offer, cx) {
    const mine = (this.toast = { text, offer, until: Date.now() + 6000 });
    cx.timer.after(6100, (cx) => { if (this.toast === mine) this.toast = null; cx.notify(); });
    cx.notify();
  }
  // Another copy wrote: read again (render is called for every shared write).
  checkRev(cx) {
    const r = shared(REV) ?? 0;
    if (r !== this.rev && !this.busy) { this.rev = r; this.reload(cx); }
  }

  newTask(fields) {
    const sp = spaces().find((s) => s.active), now = Date.now();
    return { id: uid("t"), title: "", body: "", column: this.data.columns[0]?.id, today: false, order: now, space: sp?.id ?? null,
      spaceName: sp ? spaceName(sp) : "", folder: sp?.folder ?? null, created: now, updated: now, doneAt: null, comments: [], attachments: [], ...fields };
  }
  openTask(id) {
    openTaskWindow(id);
  }
  // The board window: its last size (px, from dragging a corner or the key modes' resize keys), else 64% x 66%.
  closeBoard() { closeOverlay(props().overlay); backToPanel(BOARD, "ks-tasks"); }
  openBoard(size = shared(SIZE) ?? null, at = null) {
    const p = { board: true };
    openOverlay({ mod: "ks-tasks", kind: "window", key: BOARD, width: size?.width ?? 0.64, height: size?.height ?? 0.66, ...(at ? { at } : {}), props: p });
  }

  // ===================================================================================================================
  // Panel and board window

  initList(cx) {
    // "today" | "board"; the window remembers its own (it opens on the board).
    this.fitKey = this.board ? "boardFit" : "panelFit";
    // Column widths you dragged (px, by column id), the board window's and the panel's apart.
    this.colWKey = this.board ? "boardColWidths" : "panelColWidths"; this.colW = load(this.colWKey, {}); this.colSizes = {};
    this.viewKey = this.board ? "boardView" : "view"; this.view = load(this.viewKey, this.board ? "board" : "today");
    // This space's tasks, or all: the panel starts on this space, the window on all (each remembers its own).
    this.scopeKey = this.board ? "boardScope" : "scope"; this.all = load(this.scopeKey, this.board || Boolean(pref("tasksAll")));
    if ((props() ?? {}).all) this.all = true; // opened from the sidebar's Tasks: every space
    this.scroll = ScrollHandle.new(); this.boardX = 0;
    this.cur = { col: 0, row: 0 }; this.row = 0;
    this.drag = null; this.over = null;
    this.adding = null; this.addAfter = null; // the column (or "@today", "@backlog") whose add box is open, and the task it's under
    this.add = InputState.new({ placeholder: "A task, Enter adds it" });
    this.add.on("submit", (_e, cx) => this.submitAdd(cx));
    this.add.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.add.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.renaming = null; this.confirmDelete = null;
    this.colName = InputState.new({ placeholder: "Column name" });
    this.colName.on("submit", (_e, cx) => this.doneRename(cx));
    this.colName.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.colName.on("blur", (_e, cx) => { this.typing = false; if (this.renaming) this.doneRename(cx); });
    this.history = []; this.future = []; this.toast = null;
    if (!this.board) { takeFocus(this, cx, "ks-tasks", (c, cx) => this.command(c, cx)); watchFocus(this, cx, "ks-tasks", () => this.typing); }
    else {
      claim(this, cx, BOARD, "ks-tasks");
      // Resizable like the review and PR windows: the key modes' resize keys while it has the keyboard (lib/windows.js),
      // and its corners (ks-resize reopens it at the new size). Either way the size is kept for next time.
      trackActive(this, cx, BOARD, "ks-tasks");
      cx.spawn(async (cx) => {
        for (;;) {
          const c = await nextCommand();
          if (c === "unzoom") { this.closeBoard(); continue; }
          if (c !== "winresize") continue;
          const r = takeRequest(this, BOARD);
          if (!r) continue;
          const cur = this.size ?? { width: 1100, height: 700 }, step = 40 * (r.dir || 1);
          const size = r.reset ? null : { width: Math.max(560, Math.round(cur.width + (r.kind === "tall" ? 0 : step))), height: Math.max(360, Math.round(cur.height + (r.kind === "wide" ? 0 : step))) };
          setShared(SIZE, size); this.openBoard(size); raiseStrip();
        }
      });
    }
  }
  command(c, cx) {
    if (c === "board") this.openBoard();
    // z / the window-level zoom keys (ks-zen): the board window, unless it's open (then it closes itself).
    else if (c === "zoom") this.openBoard();
    else if (c.startsWith("open:")) this.openTask(c.slice(5)); // "ks-tasks.open:<id>": that task's window
    else if (c === "new") { this.setView(this.view, cx); this.startAdd(this.view === "today" ? "@today" : this.data.columns[this.cur.col]?.id, cx); }
  }
  setAll(on, cx) { this.all = on; save(this.scopeKey, on); this.row = 0; this.cur.row = 0; cx.notify(); }
  // Here: the tasks made in this space. A task whose space has closed is picked up by the one open space whose
  // folder (or a worktree of it) holds the task's folder most closely; when several tie (spaces in the same parent
  // folder, or ~), none does: it shows under All only. Your home folder never counts. Tasks tied to no space
  // (Anywhere) show under All, not Here.
  here(task) {
    const all = spaces(), sp = all.find((x) => x.active);
    if (!sp) return true;
    if (task.space) {
      if (task.space === sp.id) return true;
      if (all.some((x) => x.id === task.space)) return false; // its space is open: it's that one's
    }
    const f = norm(task.folder);
    if (!f) return false;
    const depth = (x) => Math.max(-1, ...this.rootsOf(x).filter((r) => f === r || f.startsWith(r + "/")).map((r) => r.split("/").length));
    const mine = depth(sp);
    return mine >= 0 && all.every((x) => x.id === sp.id || depth(x) < mine);
  }
  rootsOf(x) {
    const homeDir = norm(home());
    return [x.folder, ...(shared("ks.session")?.[x.id] ?? []).map((r) => r.root)].map(norm).filter((r) => r && r !== homeDir);
  }
  // A subtask lives in its parent (its window lists them), not as a card of its own.
  shows(task) { return !task.parent && (this.all || this.here(task)); }
  colTasks(id) { return inCol(this.data, id).filter((x) => this.shows(x)); }
  setView(v, cx) { this.view = v; save(this.viewKey, v); this.adding = null; cx.notify(); }

  // Today: what's for today, then the backlog, neither done. Each sorted by order.
  lists() {
    const d = this.data, done = doneCol(d), open = d.tasks.filter((x) => x.column !== done && this.shows(x)).sort((a, b) => a.order - b.order);
    // Proposed (by an agent, bin/ks-task): waiting for you, apart from both lists until accepted.
    const mine = open.filter((x) => !x.proposed);
    return { proposed: open.filter((x) => x.proposed), today: mine.filter((x) => x.today), backlog: mine.filter((x) => !x.today), done: d.tasks.filter((x) => x.column === done && this.shows(x)).length };
  }
  flat() { const l = this.lists(); return [...l.proposed, ...l.today, ...l.backlog]; }
  accept(task, cx) { this.apply(ops.patch(task.id, { proposed: false }), cx); this.say(`Accepted "${task.title || "Untitled"}"`, "undo", cx); }
  selected() {
    if (this.view === "today") return this.flat()[this.row] ?? null;
    const c = this.data.columns[this.cur.col];
    return c ? this.colTasks(c.id)[this.cur.row] ?? null : null;
  }

  // The add box: at the end of a list, or (`after`, a task's id) right under that task.
  startAdd(where, cx, after = null) { if (!where) return; this.adding = where; this.addAfter = after; this.add.set_value(""); this.add.focus(); cx.notify(); }
  listOf(where) { return where.startsWith("@") ? this.lists()[where.slice(1)] ?? [] : this.colTasks(where); }
  // n: a new task under the selected one, in the same list; N: at the bottom of that list.
  addHere(under, cx) {
    const sel = this.selected();
    if (this.view === "today") {
      const where = !sel || sel.proposed ? "@today" : sel.today ? "@today" : "@backlog";
      this.startAdd(where, cx, under && sel && !sel.proposed ? sel.id : null);
    } else this.startAdd(this.data.columns[this.cur.col]?.id, cx, under ? sel?.id ?? null : null);
  }
  // Enter: saves it, closes the box and selects the new task, so the next Enter opens it for details.
  submitAdd(cx) {
    const title = this.add.value().trim(), where = this.adding, after = this.addAfter;
    this.adding = null; this.addAfter = null;
    if (!title || !where) { this.handle.focus(); cx.notify(); return; }
    const fields = where === "@today" ? { today: true, column: this.data.columns[1]?.id ?? this.data.columns[0]?.id } : where === "@backlog" ? { column: this.data.columns[0]?.id } : { column: where };
    const list = this.listOf(where), i = after ? list.findIndex((x) => x.id === after) : -1;
    const loose = this.addLoose ? { space: null, spaceName: "", folder: null } : {};
    const task = this.newTask({ title, ...fields, ...loose, order: orderAt(list, i >= 0 ? list[i + 1]?.id ?? null : null) });
    this.apply(ops.create(task), cx);
    this.selectId(task.id);
    this.add.set_value(""); this.handle.focus(); cx.notify();
  }
  selectId(id) {
    if (this.view === "today") { const i = this.flat().findIndex((x) => x.id === id); if (i >= 0) this.row = i; return; }
    const x = find(this.data, id), c = x ? this.data.columns.findIndex((col) => col.id === x.column) : -1;
    if (c >= 0) { this.cur.col = c; this.cur.row = Math.max(0, this.colTasks(x.column).findIndex((y) => y.id === id)); }
  }
  // Files dropped on a list or column: a new task, called after the first file, carrying them.
  dropNew(where, paths, cx) {
    cx.spawn(async (cx) => {
      const atts = await addPaths(paths);
      if (!atts.length) return;
      const fields = where === "@today" ? { today: true, column: this.data.columns[1]?.id ?? this.data.columns[0]?.id } : where === "@backlog" ? {} : { column: where };
      this.apply(ops.create(this.newTask({ title: atts[0].name.replace(/\.[^.]+$/, ""), attachments: atts, ...fields })), cx);
    });
  }
  dropOn(task, paths, cx) {
    cx.spawn(async (cx) => { const atts = await addPaths(paths); if (atts.length) this.apply(ops.attach(task.id, atts), cx); });
  }
  remove(task, cx) {
    this.apply(ops.remove(task.id), cx);
    this.say(`Deleted "${task.title || "Untitled"}"`, "undo", cx);
  }
  toggleToday(task, cx) {
    if (task.column === doneCol(this.data)) return; // done: no Today
    const l = this.lists(), to = !task.today;
    this.apply(ops.plan(task.id, to, null, to ? l.today : l.backlog), cx);
  }

  // Columns: rename in place (click the name), ‹ › move, Delete (twice when it has tasks).
  startRename(col, cx) { this.renaming = col.id; this.colName.set_value(col.name); this.colName.focus(); cx.notify(); }
  doneRename(cx) {
    const id = this.renaming, name = this.colName.value().trim();
    this.renaming = null;
    if (id && name) this.apply(ops.renameColumn(id, name), cx);
    this.handle.focus(); cx.notify();
  }
  addColumn(cx) {
    const col = { id: uid("c"), name: "New column" };
    this.apply(ops.addColumn(col), cx);
    this.cur = { col: this.data.columns.length - 1, row: 0 };
    this.startRename(col, cx);
  }

  // ---------- dragging ----------
  // A press on a card arms a drag; it starts once the pointer moved a few pixels (a plain click opens the task).
  // While dragging, the card or column under the pointer says where it would land (this.over = { where, before }).
  // The press focuses the panel, so Esc reaches it mid-drag.
  pressCard(task, e) { this.drag = { id: task.id, x: e.position.x, y: e.position.y, moved: false }; this.handle.focus(); }
  toggleFit(cx) { save(this.fitKey, !load(this.fitKey, false)); cx.notify(); }
  // Esc or leaving the panel: nothing moves (a drag only changes the board when it's let go over a column).
  cancelDrag(cx) { const was = this.drag?.moved; this.drag = null; this.over = null; if (was) { this.justDragged = true; cx.timer.after(80, () => { this.justDragged = false; }); } cx.notify(); }
  // The pointer, over the whole view: a drag starts after a few pixels, then a copy of the card follows it.
  moveRoot(e, cx) {
    const g = this.drag;
    if (!g) return;
    if (e.local_position) this.ptr = e.local_position;
    if (!g.moved && Math.abs(e.position.x - g.x) + Math.abs(e.position.y - g.y) > 6) g.moved = true;
    if (g.moved) cx.notify();
  }
  // The card being dragged, beside the pointer (not under it, so the cards and columns below still see the pointer).
  ghost(t) {
    const g = this.drag, x = g?.moved && find(this.data, g.id);
    if (!x || !this.ptr) return null;
    const to = this.over ? (this.over.where === "@today" ? "Today" : this.over.where === "@backlog" ? "Backlog" : this.data.columns.find((c) => c.id === this.over.where)?.name) : null;
    return v_flex().absolute().left(this.ptr.x + 14).top(this.ptr.y + 8).w(240).p(9).gap(4).rounded(8).border_1().border_color(t.accent)
      .bg(t.background).shadow_lg().opacity(0.96)
      .child(div().text_size(12.5).text_color(t.foreground).truncate().child(x.title || "Untitled"))
      .child(div().text_size(10.5).text_color(to ? t.accent : t.dim).child(to ? `→ ${to}` : "Drop on a column (Esc or leaving the panel puts it back)"));
  }
  // Where the card would land: a slot that opens up between the cards.
  slot(t) { return div().h(34).mx(2).mb(6).rounded(8).border_1().border_dashed().border_color(t.accent).bg(alpha(t.accent, "14")); }
  overCard(where, list, task, e, cx) {
    if (!this.drag?.moved) return;
    const lower = e.bounds && e.local_position ? e.local_position.y > e.bounds.height / 2 : false;
    const i = list.findIndex((x) => x.id === task.id), before = lower ? list[i + 1]?.id ?? null : task.id;
    this.cardAt = `${e.position.x},${e.position.y}`;
    if (this.over?.where !== where || this.over?.before !== before) { this.over = { where, before }; cx.notify(); }
  }
  overList(where, e, cx) {
    if (!this.drag?.moved || this.cardAt === `${e.position.x},${e.position.y}`) return;
    if (this.over?.where !== where || this.over?.before !== null) { this.over = { where, before: null }; cx.notify(); }
  }
  release(cx) {
    const g = this.drag, o = this.over;
    this.drag = null; this.over = null;
    if (!g?.moved) return;
    this.justDragged = true; cx.timer.after(80, () => { this.justDragged = false; });
    if (o) {
      if (o.where === "@today" || o.where === "@backlog") this.apply(ops.plan(g.id, o.where === "@today", o.before, this.lists()[o.where.slice(1)]), cx);
      else this.apply(ops.move(g.id, o.where, o.before), cx);
    }
    cx.notify();
  }
  clickCard(task, cx) { if (this.justDragged || this.drag?.moved) return; this.openTask(task.id); }

  // ---------- keys ----------
  key(e, cx) {
    if (toStrip(e)) { cx.stop_propagation(); return; }
    if (this.typing) {
      if (e.key === "escape") { if (this.renaming) { this.renaming = null; } this.adding = null; this.addAfter = null; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      return;
    }
    // Shift+letter reads as the capital (e.key can be the lowercase letter with shift held).
    const m = e.modifiers ?? {}, k = m.shift && /^[a-z]$/.test(e.key) ? e.key.toUpperCase() : e.key, sel = this.selected();
    // cmd-z / cmd-shift-z (and ctrl-r) undo and redo, like everywhere else.
    if ((m.platform && e.key.toLowerCase() === "z") || (m.control && e.key === "r")) { this.step(!(m.shift) && !m.control, cx); cx.stop_propagation(); return; }
    if (m.platform || m.alt || m.control) return;
    if (this.drag && k === "escape") { this.cancelDrag(cx); cx.stop_propagation(); return; }
    const today = this.view === "today", flat = today ? this.flat() : null;
    const col = this.data.columns[this.cur.col], list = col ? this.colTasks(col.id) : [];
    const go = (r) => { if (today) this.row = Math.max(0, Math.min(flat.length - 1, r)); else this.cur.row = Math.max(0, Math.min(list.length - 1, r)); };
    const goCol = (c) => { this.cur.col = Math.max(0, Math.min(this.data.columns.length - 1, c)); this.cur.row = Math.min(this.cur.row, Math.max(0, this.colTasks(this.data.columns[this.cur.col].id).length - 1)); };
    const at = today ? this.row : this.cur.row;
    if (k === "j" || k === "down") go(at + 1);
    else if (k === "k" || k === "up") go(at - 1);
    else if (k === "g" && this.__g) { this.__g = false; go(0); }
    else if (k === "g") { this.__g = true; cx.timer.after(600, () => { this.__g = false; }); cx.stop_propagation(); return; }
    else if (k === "G") go(1e9);
    else if ((k === "enter" || k === "o") && sel) this.openTask(sel.id);
    else if (k === "n" || k === "N") this.addHere(k === "n", cx);
    else if (k === "t" && sel) this.toggleToday(sel, cx);
    else if (k === "a" && sel?.proposed) this.accept(sel, cx);
    else if (k === "x" && sel) this.remove(sel, cx);
    else if (k === "s") this.setAll(!this.all, cx);
    else if (k === "u") this.step(true, cx);
    else if (k === "U") this.step(false, cx);
    else if (k === "f" && !today) this.toggleFit(cx);
    else if (k === "b" || k === "tab") this.setView(today ? "board" : "today", cx);
    else if (k === "z") { if (this.board) this.closeBoard(); else this.openBoard(); }
    else if (!today && (k === "l" || k === "right") && this.cur.col < this.data.columns.length - 1) goCol(this.cur.col + 1);
    else if (!today && (k === "h" || k === "left") && this.cur.col > 0) goCol(this.cur.col - 1);
    else if (!today && (k === "L" || k === "H") && sel) {
      const to = this.data.columns[this.cur.col + (k === "L" ? 1 : -1)];
      if (to) { this.apply(ops.move(sel.id, to.id, null), cx); goCol(this.cur.col + (k === "L" ? 1 : -1)); this.cur.row = this.colTasks(to.id).length - 1; }
    }
    else if (!today && (k === "J" || k === "K") && sel) {
      const i = list.findIndex((x) => x.id === sel.id), before = k === "J" ? list[i + 2]?.id ?? null : list[i - 1]?.id;
      if (k === "K" && i === 0) return;
      this.apply(ops.move(sel.id, col.id, before), cx); go(at + (k === "J" ? 1 : -1));
    }
    else if (!today && k === "r" && col) this.startRename(col, cx);
    else if (!this.board && (k === "h" || k === "escape")) { leave("left"); }
    else if (!this.board && k === "l") { leave("right"); }
    else if (this.board && k === "escape") { this.closeBoard(); }
    else return;
    cx.stop_propagation(); cx.notify();
  }

  // ---------- drawing ----------
  card(task, t, where, list, at) {
    const dragging = this.drag?.moved && this.drag.id === task.id;
    const done = task.column === doneCol(this.data), n = (task.comments ?? []).length, files = task.attachments ?? [];
    const pics = files.filter((a) => a.kind === "image").slice(0, 3);
    const lineBefore = this.over?.where === where && this.over.before === task.id && this.drag?.id !== task.id;
    const meta = [];
    const colName = this.view === "today" ? this.data.columns.find((c) => c.id === task.column)?.name : null;
    if (colName) meta.push(colName);
    // The agent on it, else one on any of its subtasks.
    const ag = done ? null : agentOf(task) ?? this.data.tasks.filter((y) => y.parent === task.id && y.column !== doneCol(this.data)).map(agentOf).find(Boolean) ?? null;
    const subs = ag ? subagentsFor(task, ag) : [];
    const prs = prsOf(task, subs.flatMap((s) => s.prs ?? [])), lin = linearOf(task), wt = worktreeOf(task);
    if (task.assignee && !ag) meta.push(`@ ${task.assignee}`);
    const kids = this.data.tasks.filter((y) => y.parent === task.id);
    if (kids.length) meta.unshift(`☑ ${kids.filter((y) => y.column === doneCol(this.data)).length}/${kids.length}`);
    if (n) meta.push(plural(n, "comment"));
    if (files.length) meta.push(plural(files.length, "file"));
    return v_flex().flex_none()
      .when(lineBefore, (e) => e.child(this.slot(t)))
      .child(v_flex().id(`card-${task.id}`).p(9).gap(5).rounded(8).border_1()
        .border_color(dragging ? alpha(t.accent, "66") : at ? t.accent : t.border).when(dragging, (e) => e.border_dashed()).bg(t.background)
        .when(Boolean(this.drag?.moved), (e) => e.cursor_grabbing()).when(!this.drag?.moved, (e) => e.cursor_pointer()).opacity(dragging ? 0.35 : 1)
        .hover((s) => s.bg(t.hover))
        // Stopped here, so in the board window a press on a card drags the card, not the window.
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressCard(task, e); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu(task); })
        .on_mouse_move((e, cx) => this.overCard(where, list, task, e, cx))
        .on_click((_e, cx) => this.clickCard(task, cx))
        .on_drop((e, cx) => { cx.stop_propagation(); this.droppedOn = true; cx.timer.after(100, () => { this.droppedOn = false; }); this.dropOn(task, e.paths, cx); })
        .child(h_flex().gap(6).items_start()
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(done ? t.muted : t.foreground).child(task.title || "Untitled"))
          .when(!done, (e) => e.child(div().id(`today-${task.id}`).flex_none().px(5).rounded(5).text_size(10.5).cursor_pointer()
            .border_1().border_color(task.today ? t.accent : t.border).text_color(task.today ? t.accent : t.dim)
            .bg(task.today ? alpha(t.accent, "1f") : t.background)
            .tooltip(task.today ? "On today's list (t takes it off)" : "Add to today (t)")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.toggleToday(task, cx); }).child(task.today ? "☀ Today" : "☀")))
          .child(div().id(`del-${task.id}`).flex_none().px(4).rounded(4).text_size(11).text_color(t.dim).cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.ansi1)).tooltip("Delete (x), with undo")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.remove(task, cx); }).child("×")))
        // Proposed by an agent: who, and accept / dismiss right here.
        .when(Boolean(task.proposed), (e) => e.child(h_flex().gap(6).items_center().text_size(10.5)
          .child(div().flex_none().px(5).rounded(5).bg(alpha(t.accent, "1f")).border_1().border_color(alpha(t.accent, "66")).text_color(t.accent).child("proposed"))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(task.by ? `by ${task.by}` : ""))
          .child(div().id(`acc-${task.id}`).flex_none().px(6).rounded(4).text_color(t.ansi2).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); this.accept(task, cx); }).child("✓ Accept"))
          .child(div().id(`dis-${task.id}`).flex_none().px(6).rounded(4).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); this.remove(task, cx); }).child("✕ Dismiss"))))
        .when(pics.length > 0, (e) => e.child(attachRow(pics, t, `cp-${task.id}`)))
        .when(Boolean(ag) || prs.length > 0 || lin.length > 0, (e) => e.child(this.workChips(task, ag, prs, lin, wt, t, subs.filter((s) => s.running))))
        .when(meta.length > 0 || Boolean(task.spaceName), (e) => e.child(h_flex().gap(6).items_center().text_size(10.5).text_color(t.dim)
          .when(Boolean(task.spaceName), (e) => e.child(div().flex_shrink_1().min_w(0).px(5).rounded(5).border_1().border_color(t.border).max_w(140).truncate().text_color(t.muted).child(task.spaceName)))
          .child(div().flex_1().min_w(0).truncate().child(meta.join(" · "))))));
  }

  // The card's work row: the agent on it (click focuses it), its PRs (open), Linear ids, the branch.
  workChips(task, ag, prs, lin, wt, t, running = []) {
    const stop = (e) => e.on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    // Chips wrap onto the next line; a long one (`long`: a Linear title, a subagent) is cut to the card's width.
    const chip = (id, label, tone, tip, act, long = false) => stop(div().id(id).flex_none().when(long, (e) => e.max_w_full().truncate()).px(5).rounded(5).border_1().border_color(alpha(t[tone], "66")).text_color(t[tone])
      .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(tip).on_click((_e, cx) => { cx.stop_propagation(); act(cx); }).child(label));
    const [words, tone] = ag ? STATUS[ag.status] ?? [ag.status, "muted"] : [];
    return h_flex().gap(5).items_center().flex_wrap().text_size(10.5)
      .when(Boolean(ag), (e) => e.child(chip(`wa-${task.id}`, `● ${ag.status === "working" ? "agent working" : `agent ${words}`}`, tone, `${agentName(ag)} · click to go to it`, () => focusAgent(ag))))
      .children(running.slice(0, 2).map((s) => chip(`ws-${task.id}-${s.id}`, `◆ ${s.description.length > 24 ? s.description.slice(0, 23) + "…" : s.description}`, "accent",
        `A subagent of ${agentName(ag)} is on it (${s.why}); click to see what it's doing`, () => this.openTask(task.id), true)))
      .children(prs.slice(0, 2).map((p) => chip(`wp-${task.id}-${p.number}`, `#${p.number} ${prState(p)}`, prTone(p), `${p.repo}#${p.number} ${p.title}`.trim(), () => exec("open", [p.url]).catch(() => null))))
      .children(lin.slice(0, 2).map((l) => chip(`wl-${task.id}-${l.id}`, `◇ ${l.id}${l.title ? ` ${l.title.length > 30 ? l.title.slice(0, 29) + "…" : l.title}` : ""}`, "muted",
        `${l.title ? `${l.id} ${l.title} · ` : ""}${l.url ? "Open in Linear (right-click copies the id)" : "Copy (set your Linear workspace in Settings to open it)"}`, (cx) => openLinear(l, cx), true)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); copyLinear(l.id, cx); })))
      .when(Boolean(ag) && Boolean(wt.branch), (e) => e.child(div().min_w(0).truncate().text_color(t.dim).child(`⎇ ${wt.branch}`)));
  }

  addBox(where, t, inline = false) {
    if (this.adding !== where || Boolean(this.addAfter) !== inline) {
      return div().id(`add-${where}`).flex_none().h(28).px(8).flex().items_center().rounded(6).text_size(11.5).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.startAdd(where, cx)).child("+ Add task");
    }
    // Where the new task belongs: this space (its folder), or anywhere (picked up later by whoever, from any space).
    const sp = spaces().find((s) => s.active), loose = Boolean(this.addLoose) || !sp;
    return h_flex().flex_none().h(30).pl(8).pr(4).gap(6).items_center().rounded(6).border_1().border_color(t.accent).bg(t.chrome)
      .child(div().flex_1().min_w(0).h_full().child(Input.new(this.add).h_full().text_size(12).text_color(t.foreground)))
      .when(Boolean(sp), (e) => e.child(div().id("add-where").flex_none().max_w(150).truncate().h(20).px(6).flex().items_center().rounded(5)
        .text_size(10.5).text_color(loose ? t.muted : t.accent).bg(loose ? t.hover : alpha(t.accent, "1f")).cursor_pointer()
        .tooltip(loose ? "Not tied to a space: under All in every space, not Here. Click to tie it to this space" : "Tied to this space (and its folder). Click to leave it unattached")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.addLoose = !loose; this.add.focus(); cx.notify(); })
        .child(loose ? "◌ Anywhere" : `◉ ${spaceName(sp)}`)));
  }

  // A list that takes drops (today, backlog, a column): an accent end line while a card would land at its end.
  dropList(where, list, t, at, more = null) {
    const endLine = this.over?.where === where && this.over.before === null && this.drag?.moved;
    const target = this.drag?.moved && this.over?.where === where;
    return v_flex().gap(6).rounded(8).when(where.startsWith("@"), (e) => e.p(target ? 4 : 0).when(Boolean(target), (e) => e.bg(alpha(t.accent, "0d"))))
      .on_mouse_move((e, cx) => this.overList(where, e, cx))
      .on_drop((e, cx) => { cx.stop_propagation(); if (!this.droppedOn) this.dropNew(where, e.paths, cx); })
      .children(list.flatMap((x, i) => {
        const c = this.card(x, t, where, list, at === i);
        return this.adding === where && this.addAfter === x.id ? [c, this.addBox(where, t, true)] : [c];
      }))
      .when(Boolean(endLine), (e) => e.child(this.slot(t)))
      .when(Boolean(more), (e) => e.child(more))
      .child(this.addBox(where, t));
  }

  moreButton(col, hidden, t) {
    return div().id(`more-${col}`).flex_none().h(28).px(8).flex().items_center().justify_center().rounded(6).text_size(11.5).text_color(t.muted)
      .border_1().border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); (this.colLimit ??= {})[col] = (this.colLimit[col] ?? SHOW) + SHOW; cx.notify(); })
      .child(`Show ${Math.min(SHOW, hidden)} more (${hidden} not shown)`);
  }

  renderToday(t, focused) {
    const l = this.lists(), at = focused ? this.row : -1;
    const head = (label, n, hint, where = null) => h_flex().flex_none().mt(10).mb(2).gap(6).items_center().text_size(11)
      .when(Boolean(where), (e) => e.on_mouse_move((ev, cx) => this.overList(where, ev, cx)))
      .child(div().font_semibold().text_color(t.muted).child(label)).child(div().text_color(t.dim).child(String(n)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(hint));
    return v_flex().id("tasks-today").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll).px(10).pb(16)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(l.proposed.length > 0, (e) => e
        .child(head("Proposed by agents", l.proposed.length, "a or ✓ accepts · x or ✕ dismisses"))
        .child(v_flex().gap(6).children(l.proposed.map((x, i) => this.card(x, t, "@proposed", l.proposed, at === i)))))
      .child(head("Today", l.today.length, l.today.length ? "" : "nothing planned yet: drag a task here", "@today"))
      .child(this.dropList("@today", l.today, t, at - l.proposed.length))
      .child(head("Backlog", l.backlog.length, "☀ or t: do it today", "@backlog"))
      .child(this.dropList("@backlog", l.backlog, t, at - l.proposed.length - l.today.length))
      .when(l.done > 0, (e) => e.child(div().mt(12).text_size(10.5).text_color(t.dim).child(`${plural(l.done, "task")} done (in ${this.data.columns[this.data.columns.length - 1]?.name})`)));
  }

  column(c, i, t, focused, W) {
    const list = this.colTasks(c.id), on = focused && this.cur.col === i, renaming = this.renaming === c.id;
    // The first cards only (SHOW); moving down with j past them brings the next ones in.
    const limit = Math.max(this.colLimit?.[c.id] ?? SHOW, on ? this.cur.row + 1 : 0), shown = list.slice(0, limit), hidden = list.length - shown.length;
    const small = (id, label, act, tone = t.muted, tip = null) => div().id(id).flex_none().px(5).rounded(4).text_size(11).text_color(tone).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).when(Boolean(tip), (e) => e.tooltip(tip)).on_click((_e, cx) => { cx.stop_propagation(); act(cx); }).child(label);
    const deleting = this.confirmDelete === c.id;
    // The column a dragged card would land in lights up.
    const target = this.drag?.moved && this.over?.where === c.id;
    // The whole column takes a dragged card (an empty one has no cards to point at), at its end unless over a card.
    return v_flex().id(`col-${c.id}`).on_size_change((s) => { if (s?.width) this.colSizes[c.id] = s.width; })
      .when(W != null, (e) => e.flex_none().w(W)).when(W == null, (e) => e.flex_1().min_w(150)).h_full().min_h(0).rounded(9).bg(target ? alpha(t.accent, "12") : t.chrome).border_1().border_color(target ? t.accent : on ? alpha(t.accent, "88") : t.border)
      .on_mouse_move((e, cx) => this.overList(c.id, e, cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_drop((e, cx) => { cx.stop_propagation(); if (!this.droppedOn) this.dropNew(c.id, e.paths, cx); })
      .child(h_flex().flex_none().h(36).px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .when(!renaming, (e) => e
          .child(div().id(`colname-${c.id}`).flex_1().min_w(0).truncate().font_semibold().text_size(12).cursor_pointer()
            .tooltip("Click to rename (r)").on_click((_e, cx) => this.startRename(c, cx)).child(c.name))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(String(list.length))))
        .when(renaming, (e) => e
          .child(div().flex_1().h(24).px(6).flex().items_center().rounded(5).border_1().border_color(t.accent).bg(t.background)
            .child(Input.new(this.colName).h_full().text_size(12).text_color(t.foreground)))
          .child(small(`cl-${c.id}`, "‹", (cx) => this.apply(ops.shiftColumn(c.id, -1), cx), t.muted, "Move left"))
          .child(small(`cr-${c.id}`, "›", (cx) => this.apply(ops.shiftColumn(c.id, 1), cx), t.muted, "Move right"))
          .when(this.data.columns.length > 1, (e) => e.child(small(`cd-${c.id}`, deleting ? (list.length ? `Delete, ${list.length} to ${this.data.columns.find((x) => x.id !== c.id).name}?` : "Delete?") : "Delete", (cx) => {
            if (!deleting) { this.confirmDelete = c.id; cx.timer.after(4000, (cx) => { this.confirmDelete = null; cx.notify(); }); cx.notify(); return; }
            this.renaming = null; this.confirmDelete = null; this.apply(ops.removeColumn(c.id), cx); this.cur.col = 0; this.handle.focus();
          }, t.ansi1)))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id(`colbody-${c.id}`).absolute().inset_0().overflow_y_scroll().p(8)
          .child(this.dropList(c.id, shown, t, on ? this.cur.row : -1, hidden > 0 ? this.moreButton(c.id, hidden, t) : null))));
  }

  // Column widths: drag the strip between two columns (double-click it for the default width). A dragged column
  // keeps its width, in Fit too (the others share what is left).
  // Pointer positions and on_size_change sizes are window px; widths written with .w() are script px: divide by zoom.
  colGrip(c, t, gap) {
    const on = this.colDrag?.id === c.id;
    return div().id(`colgrip-${c.id}`).flex_none().w(gap).h_full().flex().justify_center().cursor_ew_resize()
      .tooltip("Drag to resize the column; double-click for the default width")
      .child(div().w(2).h_full().rounded(1).when(on, (e) => e.bg(t.accent)).when(!on, (e) => e.hover((s) => s.bg(alpha(t.accent, "66")))))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count === 2) { this.colDrag = null; delete this.colW[c.id]; save(this.colWKey, this.colW); cx.notify(); return; }
        const z = settings().zoom || 1;
        this.colDrag = { id: c.id, x: e.position.x, z, w: this.colW[c.id] ?? (this.colSizes[c.id] ? this.colSizes[c.id] / z : 236) }; cx.notify();
      });
  }
  moveColDrag(e, cx) {
    const g = this.colDrag;
    if (!g) return;
    if (e.pressed_button && e.pressed_button !== "left") return;
    if (!e.pressed_button) { this.endColDrag(); cx.notify(); return; } // released outside the panel
    const w = Math.round(Math.min(1200, Math.max(150, g.w + (e.position.x - g.x) / g.z)));
    if (w !== this.colW[g.id]) { this.colW[g.id] = w; cx.notify(); }
  }
  endColDrag() { if (!this.colDrag) return; this.colDrag = null; save(this.colWKey, this.colW); }

  // Fit (the ⇔ button, f): the columns share the width, no sideways scrolling; else each has its own width.
  // Sideways scrolling is the board's own (boardX, script px): a native sideways-only scroll area turns a vertical
  // wheel into a sideways one, so scrolling a column's cards moved the board instead. Here only a sideways swipe
  // (or shift + wheel) moves the board; an up/down wheel is left to the column under the pointer.
  renderBoard(t, focused) {
    const W = this.board ? 290 : 236, fit = this.fitKey && load(this.fitKey, false), gap = fit ? 8 : 10;
    const z = settings().zoom || 1, room = Math.max(0, (this.boardContentW ?? 0) - (this.boardViewW ?? 0));
    let x = fit ? 0 : Math.min(this.boardX ?? 0, room);
    // Moving to another column with the keys (h/l) brings it into view.
    if (!fit && this.cur.col !== this.shownCol && this.boardViewW) {
      this.shownCol = this.cur.col;
      const width = (c) => this.colW[c.id] ?? (this.colSizes[c.id] ? this.colSizes[c.id] / z : W);
      const cols = this.data.columns, left = 10 + cols.slice(0, this.cur.col).reduce((n, c) => n + width(c) + gap, 0), cw = cols[this.cur.col] ? width(cols[this.cur.col]) : 0;
      if (left - 10 < x) x = Math.max(0, left - 10);
      else if (left + cw + 10 > x + this.boardViewW) x = Math.min(room, left + cw + 10 - this.boardViewW);
      this.boardX = x;
    }
    const row = h_flex().id("tasks-board-row").p(10).items_start()
      .when(fit, (e) => e.size_full())
      .when(!fit, (e) => e.absolute().top(0).bottom(0).left(-x).on_size_change((s) => { if (s?.width) this.boardContentW = s.width / z; }))
      .children(this.data.columns.flatMap((c, i) => [this.column(c, i, t, focused, this.colW[c.id] ?? (fit ? null : W)), this.colGrip(c, t, gap)]))
      .child(div().id("col-add").flex_none().when(fit, (e) => e.w(34)).when(!fit, (e) => e.w(W * 0.6)).h(36).flex().items_center().justify_center().rounded(9).border_1().border_color(t.border)
        .text_size(12).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.addColumn(cx)).child(fit ? "+" : "+ Column"));
    return div().id("tasks-board").absolute().inset_0().overflow_hidden()
      .on_size_change((s) => { if (s?.width) this.boardViewW = s.width / z; })
      .on_window_mouse_move((e, cx) => this.moveColDrag(e, cx))
      .when(!fit, (e) => e.on_scroll_wheel((e, cx) => {
        const dx = e.delta.x || (e.modifiers?.shift ? e.delta.y : 0);
        if (!dx || Math.abs(e.delta.y) > Math.abs(e.delta.x) * 1.5 && !e.modifiers?.shift) return;
        const next = Math.max(0, Math.min(room, x - dx / z));
        if (next !== this.boardX) { this.boardX = next; cx.notify(); }
      }))
      .when(Boolean(this.colDrag), (e) => e.cursor_ew_resize())
      .child(row);
  }

  // Corner grips (the board window): ks-resize draws the outline while you drag and reopens the window at that size.
  grips(t) {
    const g = (corner) => div().id(`grip-${corner}`).absolute().size(14)
      .when(corner.includes("t"), (e) => e.top(0)).when(corner.includes("b"), (e) => e.bottom(0))
      .when(corner.includes("l"), (e) => e.left(0)).when(corner.includes("r"), (e) => e.right(0))
      .when(corner === "tl" || corner === "br", (e) => e.cursor_nwse_resize()).when(corner === "tr" || corner === "bl", (e) => e.cursor_nesw_resize())
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        if (!this.winRect) return;
        openOverlay({ mod: "ks-resize", kind: "window", frame: "none", key: "ks-resize", width: 1, height: 1, at: { x: 0, y: 0 },
          props: { rect: this.winRect, corner, zoom: settings().zoom || 1, reopen: { mod: "ks-tasks", key: BOARD, props: { board: true } } } });
      })
      .when(corner === "br", (e) => e.child(div().absolute().right(3).bottom(3).size(7).border_r_2().border_b_2().border_color(t.dim)));
    return ["tl", "tr", "bl", "br"].map(g);
  }

  renderList(cx) {
    this.checkRev(cx);
    const t = theme(), focused = this.board ? this.handle.is_focused() || this.typing : focusedNow(this, "ks-tasks", () => this.typing);
    const seg = (id, label, on, act) => segment(t, id, label, on, act);
    // `off`: nothing to do (undo / redo with an empty history): dimmed, and clicks do nothing.
    const btn = (id, label, act, tip, off = false) => div().id(id).h(24).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).text_size(11)
      .tooltip(tip).child(label)
      .when(off, (e) => e.text_color(t.dim).opacity(0.45))
      .when(!off, (e) => e.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => act(cx)));
    const l = this.lists(), toast = this.toast && Date.now() < this.toast.until ? this.toast : null;
    return v_flex().id("tasks").size_full().min_h(0).rounded(this.board ? 0 : 10).overflow_hidden().bg(t.background)
      .border_1().border_color(!this.board && focused ? t.accent : t.border).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_mouse_move((e, cx) => { if (this.board && e.bounds) this.winRect = e.bounds; this.moveRoot(e, cx); })
      .on_mouse_up("left", (_e, cx) => { this.endColDrag(); this.release(cx); })
      // Out of the panel mid-drag: the card goes back where it was (a release out there isn't seen here).
      .on_hover((on, cx) => { if (!on && this.drag) this.cancelDrag(cx); })
      .relative().when(Boolean(this.drag?.moved), (e) => e.cursor_grabbing())
      .when(this.board, (e) => e.relative()
        .on_size_change((size) => { if (size?.width && (size.width !== this.size?.width || size.height !== this.size?.height)) { this.size = size; setShared(SIZE, { width: Math.round(size.width), height: Math.round(size.height) }); } })
        .children(this.grips(t)))
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(this.board ? "Tasks board" : "Tasks"))
        .child(h_flex().gap(1).p(1).rounded(6).border_1().border_color(t.border)
          .child(seg("v-today", `Today · ${l.today.length}`, this.view === "today", (cx) => this.setView("today", cx)))
          .child(seg("v-board", "Board", this.view === "board", (cx) => this.setView("board", cx))))
        .child(h_flex().gap(1).p(1).rounded(6).border_1().border_color(t.border)
          .child(seg("s-here", this.board ? "This space" : "Here", !this.all, (cx) => this.setAll(false, cx)))
          .child(seg("s-all", `All · ${this.data.tasks.filter((x) => x.column !== doneCol(this.data)).length}`, this.all, (cx) => this.setAll(true, cx))))
        .child(div().flex_1())
        .when(this.view === "board", (e) => e.child(btn("tasks-fit", load(this.fitKey, false) ? "⇔ Fit" : "⇔", (cx) => this.toggleFit(cx),
          load(this.fitKey, false) ? "Columns fit the width; click for fixed widths (f)" : "Fit the columns to the width (f)")))
        .child(btn("tasks-undo-btn", "↶", (cx) => this.step(true, cx), this.history.length ? `Undo ${this.history[this.history.length - 1].label} (u, cmd-z)` : "Nothing to undo", !this.history.length))
        .child(btn("tasks-redo-btn", "↷", (cx) => this.step(false, cx), this.future.length ? `Redo ${this.future[this.future.length - 1].label} (U, cmd-shift-z)` : "Nothing to redo", !this.future.length))
        .when(!this.board, (e) => e.child(btn("tasks-big", "⤢", () => this.openBoard(), "Open the board in a window (z)")))
        .child(div().id("tasks-new").h(24).px(9).flex().items_center().rounded(6).bg(t.solid).text_color(t.solid_foreground).text_size(11).cursor_pointer()
          .hover((s) => s.opacity(0.85)).on_click((_e, cx) => this.startAdd(this.view === "today" ? "@today" : this.data.columns[this.cur.col]?.id, cx)).child("+ New"))
        .when(this.board, (e) => e.child(div().id("board-x").size(26).flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
          .hover((s) => s.bg(t.hover)).tooltip("Close (Esc)").on_click(() => this.closeBoard()).child("✕"))))
      .when(Boolean(toast), (e) => e.child(h_flex().flex_none().mx(8).mt(8).px(10).h(28).gap(8).items_center().rounded(7).bg(alpha(t.accent, "1f")).text_size(11.5).text_color(t.accent)
        .child(div().flex_1().truncate().child(toast.text))
        .when(Boolean(toast.offer), (e) => e.child(div().id("tasks-undo").px(6).rounded(4).cursor_pointer().font_semibold().hover((s) => s.bg(alpha(t.accent, "3a")))
          .on_click((_e, cx) => this.step(toast.offer === "undo", cx)).child(toast.offer === "undo" ? "Undo (u)" : "Redo (U)")))))
      .when(Boolean(this.error), (e) => e.child(div().p(12).text_size(12).text_color(t.ansi1).child(this.error)))
      // In the board window only the header drags the window: the add boxes, columns and lists take their presses.
      .child(div().flex_1().min_h(0).relative().when(this.board, (e) => e.on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
        .child(this.view === "today" ? this.renderToday(t, focused) : this.renderBoard(t, focused))
        .when(this.view === "today", (e) => e.child(Scrollbar.vertical("tasks-today").absolute().inset_0())))
      .child(h_flex().flex_none().h(24).px(12).items_center().border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim).truncate()
        .child(this.view === "today" ? "j/k move · Enter open · t today · n new below · N new at end · x delete · s here / all · b board · z window · drop files"
          : "h/l j/k move · n new below · N at end · H/L to column · J/K reorder · r rename column · f fit · z window · drag cards · drop files"))
      .children([this.ghost(t)].filter(Boolean));
  }

  // ===================================================================================================================
  // A task's dialog

  initTask(cx) {
    // Opened by you (props.opened, once) or built again by Herdr or a resize (the same or no props.opened): only an
    // open takes the keyboard and puts the caret in a field, so a rebuild never moves the caret you just placed.
    const p = props() ?? {}, seen = shared(SEEN) ?? {};
    this.fresh = Boolean(p.opened) && seen[this.taskId] !== p.opened;
    if (this.fresh) setShared(SEEN, Object.fromEntries([...Object.entries(seen).slice(-30), [this.taskId, p.opened]]));
    this.title = InputState.new({ placeholder: "Task title" });
    this.title.on("change", (_e, cx) => this.typed("title", this.title.value(), cx));
    this.body = TextareaState.new({ placeholder: "Details, links, anything. Saved as you type.", rows: 4 });
    this.body.set_auto_grow(3, 14);
    this.body.on("change", (_e, cx) => this.typed("body", this.body.value(), cx));
    this.note = TextareaState.new({ placeholder: "Add a comment (cmd-enter)", rows: 2 });
    this.note.set_auto_grow(2, 8);
    // A picture pasted into the description or a comment becomes one of the task's attachments.
    for (const box of [this.body, this.note]) onPasteImage(box, (a, cx) => this.apply(ops.attach(this.taskId, [a]), cx), (on, cx) => { this.working = on ? "Pasting…" : null; cx.notify(); });
    // Tab order (Tab / shift-Tab): title, the column pills, Today, the description, Add files, Paste image, the
    // comment box, Comment, Delete. The text boxes take the keyboard themselves; for the others the window keeps it
    // and rings the one Tab is on, and Enter or Space presses it. `this.stop` is where Tab is.
    this.stop = null;
    for (const [name, box] of [["title", this.title], ["body", this.body], ["note", this.note]]) box.on("focus", (_e, cx) => { this.stop = name; cx.notify(); });
    this.title.on("submit", (_e, cx) => this.goStop("body", cx));
    // Subtasks: Enter adds one and keeps the box open for the next.
    this.subAdd = InputState.new({ placeholder: "Add a subtask, Enter adds it" });
    this.subAdd.on("focus", (_e, cx) => { this.stop = "subadd"; cx.notify(); });
    this.subAdd.on("submit", (_e, cx) => this.addSubtask(cx));
    this.scroll = ScrollHandle.new();
    this.seeded = false; this.working = null;
    // The agent's screen, while it has one and it's shown: read again every 1,5 s.
    // A window doesn't always get the keyboard when it opens: until a field has it, give it again (the description).
    if (this.fresh) for (const ms of [120, 300, 600, 1000]) cx.timer.after(ms, () => { if (this.stop === null && !this.handle.is_focused()) { if (this.seeded) this.body.focus(); else this.handle.focus(); } });
    this.showScreen = true; this.screen = null;
    cx.timer.every(1500, (cx) => {
      const x = this.task(), live = agentOf(x);
      if (live) subagentsFor(x, live, 2000);
      const a = this.showScreen && !this.subPick(x) ? live : null;
      if (!a || this.reading) return;
      this.reading = true;
      cx.spawn(async (cx) => { try { const s = await screen(a.address); if (s !== this.screen) { this.screen = s; cx.notify(); } } finally { this.reading = false; } });
    });
    this.handle.focus();
  }
  stops(x) {
    const ag = agentOf(x) ? ["agent", "screen"] : [];
    return ["title", ...this.data.columns.map((c) => `col:${c.id}`), ...(x.column === doneCol(this.data) ? [] : ["today"]), ...(x.proposed ? ["accept", "dismiss"] : []), ...ag, "body", "subadd", "pick", "paste", "note", "send", "ask", "delete"];
  }
  goStop(name, cx) {
    this.stop = name;
    if (name === "title") this.title.focus(); else if (name === "body") this.body.focus(); else if (name === "note") this.note.focus();
    else if (name === "subadd") this.subAdd.focus(); else this.handle.focus();
    cx.notify();
  }
  tabStop(back, cx) {
    const l = this.stops(this.task()), i = l.indexOf(this.stop);
    this.goStop(l[i < 0 ? (back ? l.length - 1 : 0) : (i + (back ? -1 : 1) + l.length) % l.length], cx);
  }
  // Enter / Space on a ringed control: what clicking it does.
  pressStop(x, cx) {
    const s = this.stop ?? "";
    if (s.startsWith("col:")) this.apply(ops.move(x.id, s.slice(4), null), cx);
    else if (s === "today" && x.column !== doneCol(this.data)) this.apply(ops.patch(x.id, { today: !x.today }), cx);
    else if (s === "accept") this.apply(ops.patch(x.id, { proposed: false }), cx);
    else if (s === "dismiss") { this.apply(ops.remove(x.id), cx); this.closeTask(cx); }
    else if (s === "agent") { const a = agentOf(x); if (a) { this.closeTask(cx); focusAgent(a); } }
    else if (s === "screen") this.showScreen = !this.showScreen;
    else if (s === "pick") this.attachWith(cx, "Choosing…", pickAndAdd);
    else if (s === "paste") this.attachWith(cx, "Pasting…", pasteImage);
    else if (s === "send") this.sendComment(cx);
    else if (s === "ask") { const a = pickAgent(null, x.space); if (a) { this.closeTask(cx); askAgent(x, a, cx); } }
    else if (s === "delete") this.deleteTask(x, cx);
    else return false;
    return true;
  }
  deleteTask(x, cx) {
    if (!this.confirmDel) { this.confirmDel = true; cx.timer.after(4000, (cx) => { this.confirmDel = false; cx.notify(); }); cx.notify(); return; }
    this.pending = null; dropFiles(x.attachments); this.apply(ops.remove(x.id), cx); this.closeTask(cx);
  }
  task() { return find(this.data, this.taskId); }
  // First load: the fields get the task's text (later reloads leave what you're typing alone).
  syncTask() {
    const x = this.task();
    if (!x || this.seeded) return;
    this.seeded = true; this.title.set_value(x.title ?? ""); this.body.set_value(x.body ?? "");
    if (!this.fresh) return;
    if (!x.title) this.title.focus(); else this.body.focus(); // the description first (Tab moves on)
  }
  // Saved a moment after the last key; every field typed meanwhile goes in that one save.
  typed(field, value, cx) {
    if (!this.seeded) return;
    const gen = (this.gen = (this.gen ?? 0) + 1);
    const x = this.task(); if (x) x[field] = value;
    this.pending = { ...(this.pending ?? {}), [field]: value };
    this.dirty = true; cx.notify();
    cx.timer.after(600, (cx) => { if (gen === this.gen) this.flush(cx); });
  }
  flush(cx) {
    const p = this.pending; this.pending = null; this.dirty = false;
    return p ? this.apply(ops.patch(this.taskId, p), cx) : this.chain;
  }
  // Closing waits for what's still being saved: the window going away would drop it.
  closeTask(cx) {
    if (this.closing) return;
    this.closing = true;
    Promise.resolve(this.flush(cx)).then(() => this.chain).finally(() => closeOverlay(props().overlay));
  }
  attachWith(cx, label, get) {
    this.working = label; cx.notify();
    cx.spawn(async (cx) => {
      const r = await get();
      const list = Array.isArray(r) ? r : r ? [r] : [];
      this.working = list.length || label !== "Pasting…" ? null : "No picture on the clipboard";
      if (this.working) cx.timer.after(2500, (cx) => { this.working = null; cx.notify(); });
      if (list.length) this.apply(ops.attach(this.taskId, list), cx);
      cx.notify();
    });
  }
  addSubtask(cx) {
    const title = this.subAdd.value().trim();
    if (!title) return;
    const now = Date.now(), col = this.data.columns[0]?.id;
    this.apply(ops.addSub(this.taskId, { id: uid("t"), title, body: "", column: col, today: false, created: now, updated: now, doneAt: null, comments: [], attachments: [] }), cx);
    this.subAdd.set_value("");
  }
  sendComment(cx) {
    const text = this.note.value().trim();
    if (!text) return;
    this.apply(ops.comment(this.taskId, { id: uid("m"), text, at: Date.now() }), cx);
    this.note.set_value("");
  }

  renderTask(cx) {
    this.checkRev(cx);
    const t = theme(), x = this.task();
    const close = (cx) => this.closeTask(cx);
    if (!x) {
      return v_flex().size_full().p(20).gap(10).bg(t.background).text_color(t.foreground).track_focus(this.handle)
        .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
        .child(div().text_size(13).text_color(t.dim).child(this.loaded ? "This task was deleted." : "Loading…"));
    }
    const d = this.data, mono = settings().font_family ?? "JetBrains Mono";
    const ringed = (name) => this.stop === name && this.handle.is_focused();
    const ring = (name, e) => e.when(ringed(name), (e) => e.border_2().border_color(t.accent));
    const pill = (id, label, on, act, tone = t.accent, name = null) => ring(name, div().id(id).h(24).px(9).flex().items_center().rounded(12).text_size(11).cursor_pointer()
      .border_1().border_color(on ? tone : t.border).bg(on ? alpha(tone, "1f") : t.background).text_color(on ? tone : t.muted)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => act(cx)).child(label));
    const btn = (id, label, act, tone = t.muted, name = null) => ring(name, div().id(id).h(26).px(10).flex().items_center().rounded(6).border_1().border_color(t.border)
      .text_size(11.5).text_color(tone).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => act(cx)).child(label));
    const section = (label, extra = null) => h_flex().mt(14).mb(6).gap(8).items_center()
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(label)).child(div().flex_1().h(1).bg(t.border)).when(Boolean(extra), (e) => e.child(extra));
    const comments = [...(x.comments ?? [])].sort((a, b) => a.at - b.at);
    // Activity: comments and history in one timeline, oldest first (a task made before history existed starts here).
    const activity = [...comments.map((c) => ({ kind: "comment", at: c.at, c })), ...(x.history ?? []).map((h, i) => ({ kind: "event", at: h.at, h, i }))]
      .sort((a, b) => a.at - b.at || (a.kind === "event" ? -1 : 1));
    return resizable(this, v_flex().id("task").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_drop((e, cx) => this.attachWith(cx, "Adding…", () => addPaths(e.paths)))
      .on_key_down((e, cx) => {
        const m = e.modifiers ?? {};
        if (e.key === "escape") { close(cx); cx.stop_propagation(); return; }
        if (e.key === "tab" && !m.platform && !m.control && !m.alt) { this.tabStop(Boolean(m.shift), cx); cx.stop_propagation(); return; }
        if ((e.key === "enter" || e.key === "space") && !m.platform && this.handle.is_focused() && this.pressStop(x, cx)) { cx.stop_propagation(); return; }
        if (e.key === "enter" && m.platform && this.note.value().trim()) { this.sendComment(cx); cx.stop_propagation(); }
      })
      .child(h_flex().flex_none().h(44).px(16).gap(8).items_center().border_b(1).border_color(t.border)
        // Presses here are the input's (selecting, placing the caret), not a drag of the window: only the bar around
        // it moves the window.
        .child(div().flex_1().h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.chrome)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.title).h_full().text_size(14).font_semibold().text_color(t.foreground)))
        .child(div().id("task-x").size(26).flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => close(cx)).child("✕")))
      // The body never drags the window (its inputs, text and buttons take the press); the title bar does.
      .child(div().flex_1().min_h(0).relative().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(v_flex().id("task-body").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll).px(16).pt(12).pb(20)
          .child(h_flex().flex_wrap().gap(6).items_center()
            .children(d.columns.map((c) => pill(`tc-${c.id}`, c.name, x.column === c.id, (cx) => this.apply(ops.move(x.id, c.id, null), cx), t.accent, `col:${c.id}`)))
            .when(x.column !== doneCol(d), (e) => e.child(div().w(8)).child(pill("tt", x.today ? "☀ Today" : "☀ Add to today", Boolean(x.today), (cx) => this.apply(ops.patch(x.id, { today: !x.today }), cx), t.accent, "today"))))
          .when(Boolean(x.parent && find(d, x.parent)), (e) => e.child(div().id("t-parent").mt(8).text_size(11).text_color(t.accent).cursor_pointer()
            .hover((s) => s.text_color(t.foreground)).tooltip("Open the parent task")
            .on_click((_e, cx) => { this.closeTask(cx); openTaskWindow(x.parent); }).child(`↑ Subtask of ${find(d, x.parent)?.title || "Untitled"}`)))
          .child(h_flex().mt(8).gap(8).text_size(10.5).text_color(t.dim)
            // Its space, with × to leave it unattached (no space, folder or branch: anyone's to pick up later).
            .when(Boolean(x.space || x.folder || x.spaceName), (e) => e.child(h_flex().pl(5).pr(2).gap(3).items_center().rounded(5).border_1().border_color(t.border).text_color(t.muted)
              .child(div().max_w(200).truncate().child(x.spaceName || tilde(x.folder) || "a space"))
              .child(div().id("t-detach").px(3).rounded(3).cursor_pointer().text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Leave it unattached: no space, folder or branch, so it shows under All in every space, not Here")
                .on_click((_e, cx) => this.apply(ops.patch(x.id, { space: null, spaceName: "", folder: null,
                  ...(x.source ? { source: { ...x.source, branch: "" } } : {}), ...(agentOf(x) ? {} : { worker: null }) }), cx)).child("×"))))
            .when(!(x.space || x.folder || x.spaceName), (e) => e.child(div().px(5).rounded(5).bg(t.hover).text_color(t.muted)
              .tooltip("Not tied to a space: under All in every space, not Here").child("◌ Anywhere")))
            .child(div().child(`${x.by ? `by ${x.by} · ` : ""}created ${ago(x.created)} · updated ${ago(x.updated)}${x.assignee ? ` · @ ${x.assignee}` : ""}${this.dirty ? " · saving…" : ""}`)))
          .when(Boolean(x.proposed), (e) => e.child(h_flex().mt(10).px(10).h(32).gap(8).items_center().rounded(7).bg(alpha(t.accent, "1f")).text_size(11.5).text_color(t.accent)
            .child(div().flex_1().truncate().child("Proposed by an agent: accept it to keep it (an agent may then start on it)"))
            .child(ring("accept", div().id("tp-acc").px(7)).rounded(4).cursor_pointer().font_semibold().hover((s) => s.bg(alpha(t.accent, "3a"))).on_click((_e, cx) => this.apply(ops.patch(x.id, { proposed: false }), cx)).child("Accept"))
            .child(ring("dismiss", div().id("tp-dis").px(7)).rounded(4).cursor_pointer().hover((s) => s.bg(alpha(t.accent, "3a"))).on_click((_e, cx) => { this.apply(ops.remove(x.id), cx); close(cx); }).child("Dismiss"))))
          .child(this.renderWork(x, t, section, btn, mono))
          .child(section("Description"))
          .child(div().rounded(6).border_1().border_color(t.border).bg(t.chrome).px(8).py(6)
            .child(Textarea.new(this.body).w_full().text_size(12.5).text_color(t.foreground).font_family(mono)))
          .child(this.renderSubtasks(x, t, section))
          .child(section(`Attachments${(x.attachments ?? []).length ? ` · ${(x.attachments ?? []).length}` : ""}`,
            h_flex().gap(6)
              .child(btn("ta-pick", "Add files…", (cx) => this.attachWith(cx, "Choosing…", pickAndAdd), t.muted, "pick"))
              .child(btn("ta-paste", "Paste image", (cx) => this.attachWith(cx, "Pasting…", pasteImage), t.muted, "paste"))))
          .when(Boolean(this.working), (e) => e.child(div().mb(6).text_size(11).text_color(t.dim).child(this.working)))
          .child((x.attachments ?? []).length
            ? attachRow(x.attachments, t, `ta-${x.id}`, { big: true, onRemove: (a, cx) => { this.apply(ops.unattach(x.id, a.id), cx); dropFiles([a]); } })
            : div().h(56).flex().items_center().justify_center().rounded(8).border_1().border_color(t.border).text_size(11.5).text_color(t.dim)
              .child("Drop files here, or Add files / Paste image"))
          .child(section(`Activity${comments.length ? ` · ${plural(comments.length, "comment")}` : ""}`))
          .when(!activity.length, (e) => e.child(div().mb(8).text_size(11.5).text_color(t.dim).child("No activity yet: moves, edits, attachments and comments show here.")))
          .children(activity.map((a) => a.kind === "event"
            // A history line: a dot on the timeline, what happened, who, when.
            ? h_flex().id(`ev-${a.i}`).mb(6).pl(4).gap(8).items_center().text_size(11)
              .child(div().size(6).flex_none().rounded(3).bg(t.border))
              .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(a.h.text))
              .child(div().flex_none().text_color(t.dim).child(`${a.h.by && a.h.by !== "you" ? `${a.h.by} · ` : ""}${ago(a.h.at)}`))
            : v_flex().id(`cm-${a.c.id}`).mb(8).p(9).gap(4).rounded(8).border_1().border_color(t.border).bg(t.chrome)
              .child(h_flex().gap(6).text_size(10.5).text_color(t.dim).child(div().flex_1().truncate().child(`${a.c.by ? `${a.c.by} · ` : ""}${ago(a.c.at)}`))
                .child(div().id(`cmx-${a.c.id}`).px(5).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.apply(ops.uncomment(x.id, a.c.id), cx)).child("Delete")))
              .child(div().text_size(12.5).text_color(t.foreground).child(a.c.text))))
          .child(div().rounded(6).border_1().border_color(t.border).bg(t.chrome).px(8).py(6)
            .child(Textarea.new(this.note).w_full().text_size(12.5).text_color(t.foreground)))
          .child(h_flex().mt(6).gap(8).items_center()
            .child(div().flex_1())
            .child(ring("send", div().id("cm-send").h(26)).px(10).flex().items_center().rounded(6).bg(t.solid).text_color(t.solid_foreground).text_size(11.5).cursor_pointer()
              .hover((s) => s.opacity(0.85)).on_click((_e, cx) => this.sendComment(cx)).child("Comment"))))
        .child(Scrollbar.vertical("task-body").absolute().inset_0()))
      .child(h_flex().flex_none().h(40).px(16).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().text_size(10.5).text_color(t.dim).child("Tab / shift-Tab move · Enter presses · Esc closes · drop files to attach"))
        .child(btn("task-ask", "Ask agent", (cx) => {
          const a = pickAgent(null, x.space);
          if (!a) { notify({ title: "No agent to ask", body: "Start an agent first, or right-click a card for the list", level: "warning", timeout: 3000 }); return; }
          this.closeTask(cx); askAgent(x, a, cx);
        }, t.muted, "ask"))
        .child(btn("task-del", this.confirmDel ? (this.stop === "delete" ? "Press again to delete" : "Click again to delete") : "Delete task", (cx) => this.deleteTask(x, cx), t.ansi1, "delete"))),
    t, TASK_SIZE, { mod: "ks-tasks", key: `ks-task-${x.id}`, props: { task: x.id }, min: TASK_MIN });
  }

  // Subtasks: each a task of its own (its own agent, PR, worktree), ticked done here or opened in its window.
  renderSubtasks(x, t, section) {
    const d = this.data, last = doneCol(d), kids = d.tasks.filter((y) => y.parent === x.id).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const doneN = kids.filter((y) => y.column === last).length;
    return v_flex()
      .child(section(`Subtasks${kids.length ? ` · ${doneN}/${kids.length}` : ""}`))
      .children(kids.map((k) => {
        const on = k.column === last, ag = on ? null : agentOf(k), prs = prsOf(k), col = d.columns.find((c) => c.id === k.column);
        const [words, tone] = ag ? STATUS[ag.status] ?? [ag.status, "muted"] : [];
        return h_flex().id(`sub-${k.id}`).h(28).px(6).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.closeTask(cx); openTaskWindow(k.id); })
          .child(div().id(`subx-${k.id}`).size(14).flex_none().flex().items_center().justify_center().rounded(3).border_1()
            .border_color(on ? t.accent : t.border).bg(on ? t.accent : t.background).text_size(10).text_color(t.solid_foreground)
            .tooltip(on ? "Not done" : "Done").on_click((_e, cx) => { cx.stop_propagation(); this.apply(ops.tick(k.id, !on), cx); }).child(on ? "✓" : ""))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(on ? t.dim : t.foreground).when(on, (e) => e.line_through()).child(k.title || "Untitled"))
          .when(Boolean(ag), (e) => e.child(div().flex_none().text_size(10.5).text_color(t[tone]).child(`● ${words}`)))
          .children(prs.slice(0, 2).map((p) => div().flex_none().text_size(10.5).text_color(t[prTone(p)]).child(`#${p.number} ${prState(p)}`)))
          .when(!on && col && col.id !== d.columns[0]?.id, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(col.name)));
      }))
      .child(div().mt(4).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(this.stop === "subadd" ? t.accent : t.border).bg(t.chrome)
        .child(Input.new(this.subAdd).h_full().text_size(12).text_color(t.foreground)));
  }

  // The subagent the window shows (its id), or null for the agent's own screen. At first: a running subagent of the task.
  subPick(x) {
    const a = agentOf(x);
    if (!a) return null;
    const subs = subagentsFor(x, a, 2000);
    if (this.sub !== undefined) return subs.some((s) => s.id === this.sub) ? this.sub : null;
    return subs.find((s) => s.running)?.id ?? null;
  }

  // The work section: the agent on it (Focus agent, its screen), PRs, Linear issues, worktree. Nothing when the task
  // has none of these.
  renderWork(x, t, section, btn, mono) {
    const ag = agentOf(x), subs = ag ? subagentsFor(x, ag, 2000) : [], pick = this.subPick(x), sub = subs.find((s) => s.id === pick);
    const prs = prsOf(x, subs.flatMap((s) => s.prs ?? [])), lin = linearOf(x), wt = worktreeOf(x);
    const done = x.column === doneCol(this.data), gone = !ag && x.worker && !done;
    if (!ag && !gone && !prs.length && !lin.length && !x.worker) return div();
    const [words, tone] = ag ? STATUS[ag.status] ?? [ag.status, "muted"] : [];
    const row = (label, el) => h_flex().min_h(26).gap(8).items_center().text_size(11.5).child(div().w(70).flex_none().text_color(t.dim).child(label)).child(el);
    const link = (id, label, tone, tip, act) => div().id(id).px(6).h(22).flex().items_center().rounded(5).border_1().border_color(alpha(t[tone], "66")).text_color(t[tone])
      .text_size(11).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(tip).on_click((_e, cx) => act(cx)).child(label);
    return v_flex()
      .child(section("Work"))
      .when(Boolean(ag), (e) => e.child(row("Agent", h_flex().flex_1().min_w(0).gap(8).items_center()
        .child(div().flex_none().text_color(t[tone]).child(`● ${words}`))
        .child(div().flex_1().min_w(0).truncate().child(agentName(ag)))
        .child(btn("tw-focus", "Focus agent", (cx) => { this.closeTask(cx); focusAgent(ag); }, t.accent, "agent"))
        .child(btn("tw-screen", this.showScreen ? "Hide screen" : "Show screen", (cx) => { this.showScreen = !this.showScreen; if (this.showScreen) this.sub = null; cx.notify(); }, t.muted, "screen")))))
      // Its subagents for this task (Claude Code): click one to watch it below instead of the agent's screen.
      .when(subs.length > 0, (e) => e.child(row("Subagents", v_flex().flex_1().min_w(0).gap(2).children(subs.map((s) => h_flex().id(`tw-sub-${s.id}`).h(24).px(6).gap(8).items_center()
        .rounded(5).cursor_pointer().bg(pick === s.id ? t.selected : t.background).hover((st) => st.bg(t.hover))
        .tooltip(`${s.why}${s.cwd ? ` · ${tilde(s.cwd)}` : ""} · click to watch it`)
        .on_click((_e, cx) => { this.sub = pick === s.id ? null : s.id; this.showScreen = true; cx.notify(); })
        .child(div().flex_none().text_color(s.running ? t.accent : t.dim).child(s.running ? "◆ working" : "✓ finished"))
        .child(div().flex_1().min_w(0).truncate().child(s.description || s.id))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(ago(s.updated))))))))
      .when(Boolean(ag) && this.showScreen, (e) => e.child(v_flex().mt(4).mb(4).p(8).rounded(6).border_1().border_color(t.border).bg(t.chrome).overflow_hidden()
        .text_size(10.5).font_family(mono).text_color(t.muted)
        .child(div().pb(4).text_color(t.dim).child(sub ? `${sub.description}: what it's done lately (a subagent has no terminal; Focus agent goes to ${ag.title || "its agent"})` : `${agentName(ag)}: its screen`))
        .children((sub ? (sub.lines?.length ? sub.lines.join("\n") : "Nothing yet.") : this.screen ?? "Reading its screen…").split("\n")
          .map((l) => div().h(15).whitespace_nowrap().overflow_hidden().child(l || "\u00a0")))))
      .when(Boolean(gone), (e) => e.child(row("Agent", div().text_color(t.dim).child(`${x.assignee ? `${x.assignee}: ` : ""}its terminal is closed`))))
      .when(prs.length > 0, (e) => e.child(row("PRs", v_flex().flex_1().min_w(0).gap(3).children(prs.map((p) => h_flex().gap(8).items_center()
        .child(link(`tw-pr-${p.number}`, `${p.repo}#${p.number}`, prTone(p), "Open on GitHub", () => exec("open", [p.url]).catch(() => null)))
        .child(div().flex_none().text_color(t[prTone(p)]).child(prState(p)))
        .child(div().flex_1().min_w(0).truncate().child(p.title)))))))
      .when(lin.length > 0, (e) => e.child(row("Linear", v_flex().flex_1().min_w(0).gap(3).children(lin.map((l) => h_flex().gap(8).items_center()
        .child(link(`tw-lin-${l.id}`, l.url ? `${l.id} ↗` : l.id, l.url ? "accent" : "muted",
          l.url ? `Open ${l.url} (right-click copies the id)` : "Copy (set your Linear workspace in Settings to open it)", (cx) => openLinear(l, cx))
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); copyLinear(l.id, cx); }))
        .child(div().flex_1().min_w(0).truncate().text_color(l.title ? t.foreground : t.dim).child(l.title || "title not seen yet")))))))
      .when(Boolean(wt.folder), (e) => e.child(row("Worktree", h_flex().flex_1().min_w(0).gap(8).items_center()
        .child(div().id("tw-wt").min_w(0).truncate().cursor_pointer().hover((s) => s.text_color(t.accent)).tooltip("Copy the path")
          .on_click((_e, cx) => { cx.write_to_clipboard(wt.folder); notify({ title: "Copied the path", level: "info", timeout: 1500 }); }).child(tilde(wt.folder)))
        .when(Boolean(wt.branch), (e) => e.child(div().flex_none().text_color(t.dim).child(`⎇ ${wt.branch}`))))));
  }

  renderMenu() {
    const t = theme(), rows = menuRows(this.menu);
    const choose = (i, cx) => { setTarget(null); closeOverlay(props().overlay); rows[i]?.act(cx); };
    return v_flex().id("task-menu").track_focus(this.handle).size_full().p(5).bg(t.popover).text_size(12.5).text_color(t.foreground)
      .on_hover((on) => { if (!on) setTarget(null); })
      .on_key_down((e, cx) => {
        if (e.key === "escape") { setTarget(null); closeOverlay(props().overlay); return; }
        if (e.key === "down" || e.key === "j") this.at = (this.at + 1) % rows.length;
        else if (e.key === "up" || e.key === "k") this.at = (this.at + rows.length - 1) % rows.length;
        else if (e.key === "enter") return choose(this.at, cx);
        else return;
        setTarget(rows[this.at]?.target ?? null);
        cx.stop_propagation(); cx.notify();
      })
      .on_mouse_down_out(() => setTarget(null))
      .child(div().px(8).h(16).text_size(10.5).text_color(t.dim).truncate().child(this.menu.title || "Untitled"))
      .children(rows.map((r, i) => v_flex()
        .when(Boolean(r.sep), (e) => e.child(div().mx(7).my(2).h(1).bg(t.border)))
        .child(h_flex().id(`tm-${i}`).h(MENU_ROW - (r.sep ? 5 : 0)).px(8).items_center().rounded(6).cursor_pointer()
          .when(i === this.at, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_hover((on, cx) => { if (on) { this.at = i; setTarget(r.target ?? null); cx.notify(); } })
          .on_click((_e, cx) => choose(i, cx))
          .child(div().flex_1().min_w(0).truncate().text_color(r.agent ? t.foreground : t.muted).child(r.label)))));
  }

  render(cx) {
    if (this.menu) return this.renderMenu();
    if (this.taskId) return this.renderTask(cx);
    return this.board ? this.renderList(cx) : dimmed(this, this.renderList(cx));
  }
}
