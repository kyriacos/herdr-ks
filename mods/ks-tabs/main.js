import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, run, openOverlay, theme, window, shared, setShared, layout, settings, focused, props, nextCommand, agents, panes, terminals, hc, exec, appHome, notify } from "herdr";
import { renameWith, givenTab, resetName, spaceName } from "./lib/spacenames.js";
import { closeTab, closePane, tabName, tabProgram } from "./close.js";
import * as sessions from "./lib/sessions.js";
import * as closing from "./lib/closing.js";
import { pref } from "./lib/prefs.js";
import { arrange } from "./lib/arrange.js";
import { prune } from "./lib/cache.js";
import { tidyTasks } from "./archive.js";
import { menuView, shortcut, PAD, ROW, LINE, HEAD } from "./menu.js";
import { dimmed } from "./lib/focus.js";
import { alpha } from "./lib/color.js";

// The tab menu's height: its rows (Rename, maybe Reset, New tab, Move to a new space, one per other space, Close),
// two separators, and the three "Ask before closing" choices under their heading.
const tabMenuHeight = (id, space) => 2 * PAD + (4 + (givenTab(id) ? 1 : 0) + moveTargets(space).length + 3) * ROW + 2 * LINE + HEAD;

// Moving a tab to another space. Herdr has no such command, but a terminal can leave its pane and keep running
// (terminal.park) and get a pane again as a new tab of the shown space (terminal.keep): so the tab's terminals are
// parked, the target space shown, and they come back there (the first as the tab, the others split beside it), with
// the tab's name. Agents, scrollback and keep carry over. The view follows the tab. Each step is awaited through the
// CLI (`herdr-app do`, which answers with the new ids); run() returns nothing.
const CLI = 'for b in herdr-app "$HOME/.local/bin/herdr-app" /Applications/Herdr.app/Contents/MacOS/Herdr; do command -v "$b" >/dev/null 2>&1 && exec "$b" do "$@"; done; exit 127';
async function cli(name, args = {}) {
  const r = await exec("sh", ["-c", CLI, "sh", name, JSON.stringify(args)], { timeout: 15000 });
  let out = null; try { out = JSON.parse(r.stdout); } catch {}
  if (r.code !== 0 || out?.error) throw new Error(out?.error || r.stderr || `${name} failed`);
  return out ?? {};
}
// The tabs a tab can move to: every other space, by name.
const moveTargets = (space) => spaces().filter((s) => s.id !== space);
async function moveTab(id, target) {
  const from = spaces().find((s) => s.tabs.some((c) => c.id === id)), tab = from?.tabs.find((c) => c.id === id);
  if (!tab) return;
  // Only running terminals move: a pane whose program has ended can't be parked (and parking failing halfway once
  // left an agent running with no tab). Ended panes are left behind and go with the old tab.
  const live = new Set((terminals() ?? []).filter((t) => t.state !== "finished" && t.state !== "exited").map((t) => t.address));
  const terms = panes().filter((p) => p.tab === id && p.terminal && live.has(p.terminal)).map((p) => p.terminal);
  if (!terms.length) { notify({ title: "Can't move this tab", body: "Nothing runs in it to move", level: "warning", timeout: 3000 }); return; }
  const name = tab.named ? tab.name : null;
  let placeholder = null, newSpace = null;
  const parked = [];
  try {
    if (!target) {
      // A new space in the tab's folder; its own first tab goes once the moved one is in.
      const cwd = terminals().find((t) => t.address === terms[0])?.cwd;
      const r = await cli("space.new", { ...(cwd ? { folder: cwd } : {}), focus: false });
      target = newSpace = r.space; placeholder = r.tab;
    }
    for (const t of terms) { await cli("terminal.park", { terminal: t }); parked.push(t); }
    await cli("space.select", { id: target });
    const first = await cli("terminal.keep", { terminal: terms[0], place: "tab" });
    parked.shift();
    for (const t of terms.slice(1)) { await cli("pane.focus", { terminal: terms[0] }); await cli("terminal.keep", { terminal: t, place: "right" }); parked.shift(); }
    if (name) await cli("tab.rename", { id: first.tab, name }).catch(() => null);
    if (placeholder) await cli("tab.close", { id: placeholder, confirmed: true }).catch(() => null);
    await cli("tab.select", { id: first.tab }).catch(() => null);
  } catch (e) {
    // Nothing is lost: every terminal still without a pane gets a tab back in the space it came from, and a space
    // made for the move goes again.
    await cli("space.select", { id: from.id }).catch(() => null);
    for (const t of parked) await cli("terminal.keep", { terminal: t, place: "tab" }).catch(() => null);
    if (newSpace && !terms.some((t) => !parked.includes(t))) await cli("space.close", { id: newSpace, confirmed: true }).catch(() => null);
    // The old space may have closed with its last tab: then they're in the space shown now.
    const back = spaces().find((x) => x.id === from.id) ?? spaces().find((x) => x.active);
    notify({ title: "Couldn't move the tab", body: `${String(e?.message ?? e)}. Nothing was lost: its terminals have a tab again in ${spaceName(back)}.`, level: "error" });
  }
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    // A tab's right-click menu is this mod again, opened as a popup with props { menu: { id, space } }.
    if (props()?.menu) {
      this.at = 0;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    this.recordSessions(cx);
    // ks: tasks agents proposed (bin/ks-task), counted on the Tasks button; read now, every 30 s, and at once when
    // ks-task wrote (the command `tasks-changed`).
    this.tasksChanged(cx, false);
    // Marks of what had the keyboard, from before a restart or reinstall: nothing has it yet.
    setShared("ks.activeWindow", null); setShared("ks.activePanel", null);
    // ks: the side panel's side and the sidebar's order, as set in ks-settings (lib/arrange.js).
    cx.timer.after(1500, () => { try { arrange(); } catch (e) { console.log("ks-tabs: arrange failed", String(e)); } });
    // ks: the GitHub cache drops what hasn't been refreshed in `cacheDays` days (settings), now and every 6 h.
    const tidy = () => prune(pref("cacheDays") ?? 7);
    cx.timer.after(20000, tidy); cx.timer.every(6 * 3600000, tidy);
    // ks: tasks whose space is gone for good go to the archive, and old archived ones are deleted (./archive.js).
    cx.timer.after(120000, () => tidyTasks()); cx.timer.every(3600000, () => tidyTasks());
    cx.timer.every(30000, (cx) => this.tasksChanged(cx, false));
    // ks: close for real what has waited 30 s (lib/closing.js); redraw the Undo chip's countdown meanwhile.
    closing.finish();
    cx.timer.every(1000, (cx) => { if (closing.pending().length) { closing.finish(); cx.notify(); } });
    // cmd-shift-w: the shown tab, or `close:<id>` for another one. cmd-w (`close-pane`): the focused pane,
    // here and not in ks-pane, as the tab bar has one copy and every pane header would get it.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "close") closeTab(focused()?.tab ?? spaces().find(s => s.active)?.tabs.find(c => c.active)?.id);
        else if (command.startsWith("close:")) closeTab(command.slice("close:".length));
        else if (command === "close-pane" && focused()?.pane) closePane(focused().pane);
        // `move:<tab>` (to a new space) or `move:<tab>:<space>`: the tab menu's Move to …, for keys and scripts.
        else if (command.startsWith("move:")) { const [, tab, space] = command.split(":"); moveTab(tab, space || null); }
        // ks: undo a close (⌘⇧T: the latest; the toast: `undo:<key>`), lib/closing.js.
        else if (command.startsWith("soft-close:")) closing.closeTab(command.slice("soft-close:".length));
        else if (command === "close-space") { const sp = spaces().find(s => s.active); if (sp) closing.askSpace(sp.id); }
        else if (command === "undo") closing.undo(null);
        else if (command.startsWith("undo:")) closing.undo(command.slice("undo:".length));
        else if (command === "tasks-changed") this.tasksChanged(cx, true);
        // Local change: panel:files / panel:changes (cmd-shift-e / cmd-shift-g) toggle the side panel like its buttons.
        else if (command.startsWith("panel:")) {
          const id = command.slice("panel:".length), root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
          if (panel && !panel.hidden && body?.active === id) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }
        cx.notify();
      }
    });
  }

  // ks: how many tasks wait for you to accept them (shared "ks-tasks.proposed"); a new one is announced. `fresh`:
  // ks-task just wrote, so the Tasks panel reads the file again too (shared "ks-tasks.rev").
  tasksChanged(cx, fresh) {
    cx.spawn(async (cx) => {
      const r = await exec("cat", [`${appHome()}/data/ks-tasks.json`]).catch(() => null);
      let tasks = [];
      try { tasks = JSON.parse(r?.stdout || "{}").tasks ?? []; } catch { return; }
      const proposed = tasks.filter((t) => t.proposed), seen = new Set(this.proposedIds ?? []);
      const fresh_ = this.proposedIds ? proposed.filter((t) => !seen.has(t.id)) : [];
      this.proposedIds = proposed.map((t) => t.id);
      if ((shared("ks-tasks.proposed") ?? 0) !== proposed.length) setShared("ks-tasks.proposed", proposed.length);
      if (fresh) setShared("ks-tasks.rev", Date.now());
      if (fresh_.length && pref("taskToasts")) notify({ title: fresh_.length === 1 ? "Task proposed" : `${fresh_.length} tasks proposed`,
        body: fresh_.map((t) => `${t.title}${t.by ? ` (${t.by})` : ""}`).join("\n").slice(0, 300), level: "info", timeout: 6000 });
      cx.notify();
    });
  }

  // ks: which session (Claude Code, Codex) each agent terminal runs, every 20 s, into shared "ks.sessions" (see
  // lib/sessions.js), so a terminal lost to a reboot can resume it. The session log is read again when the
  // agent's pid changes, every 3 minutes (for its title), and every sweep until it has a conversation; shared state is written only when something changed.
  recordSessions(cx) {
    const seen = new Map(); // pid -> { at, info }
    const python = async (args) => {
      let r = await exec("python3", args).catch(() => null);
      if (!r || r.code !== 0) r = await exec("/usr/bin/python3", args).catch(() => null);
      return r?.code === 0 ? r.stdout : null;
    };
    const sweep = async () => {
      const live = agents().filter(sessions.appOf);
      const pids = {};
      for (const a of live) {
        const r = await hc(["get", a.address]).catch(() => null);
        try { const pid = JSON.parse(r.stdout).foreground?.pid; if (pid) pids[a.address] = pid; } catch {}
      }
      const stale = Object.values(pids).filter((pid) => !seen.get(pid)?.info || Date.now() - seen.get(pid).at > 180000);
      if (stale.length) {
        const out = await python(["-I", `${appHome()}/mods/ks-tabs/session_of.py`, ...stale.map(String)]);
        let found = {}; try { found = JSON.parse(out ?? "{}"); } catch {}
        for (const pid of stale) seen.set(pid, { at: Date.now(), info: found[String(pid)] ?? null });
      }
      const before = sessions.all(), next = { ...before }, ps = panes();
      let changed = false;
      for (const a of live) {
        const info = seen.get(pids[a.address])?.info;
        if (!info) continue;
        const old = before[a.address] ?? {}, pane = ps.find((p) => p.terminal === a.address)?.pane ?? old.pane ?? null;
        const rec = { sessionId: info.sessionId, app: info.app ?? "claude", cwd: info.cwd, title: info.title ?? null, pane, tab: a.tab ?? old.tab ?? null, carded: old.carded ?? null };
        const same = ["sessionId", "app", "cwd", "title", "pane", "tab"].every((k) => rec[k] === old[k]);
        // `at` (last seen running) is refreshed at most every 10 minutes, so a sweep doesn't write for nothing.
        if (!same || Date.now() - (old.at ?? 0) > 600000) { next[a.address] = { ...rec, at: Date.now() }; changed = true; }
      }
      // A terminal that came back after a reboot (made after its session last ran) and shows a shell: draw the
      // session's card in it once, with resume on Enter.
      const alive = new Set(live.map((a) => a.address));
      for (const [addr, rec] of Object.entries(next)) {
        if (alive.has(addr) || !rec.sessionId || !pref("resumeCard") || !sessions.hasCard(rec)) continue;
        const r = await hc(["get", addr]).catch(() => null);
        let info = null; try { info = JSON.parse(r.stdout); } catch {}
        if (!info || info.state !== "live" || !(info.created_ms > (rec.at ?? 0)) || rec.carded === info.created_ms) continue;
        if (!/(^|\/)-?(zsh|bash|fish|sh|dash|ksh)$/.test(info.foreground?.argv?.[0] ?? "")) continue;
        next[addr] = { ...rec, carded: info.created_ms }; changed = true;
        sessions.showCard(addr, rec);
      }
      // Forget terminals that are gone (their tab closed) once a week has passed, and only once Herdr knows them.
      const known = new Set((terminals() ?? []).map((t) => t.address));
      if (known.size) for (const [addr, rec] of Object.entries(next)) {
        if (!known.has(addr) && Date.now() - (rec.at ?? 0) > 7 * 86400000) { delete next[addr]; changed = true; }
      }
      if (changed) setShared(sessions.KEY, next);
    };
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try { await sweep(); } catch (e) { console.log("ks-tabs: session sweep failed", String(e)); }
      busy = false;
    };
    cx.spawn(async () => tick());
    cx.timer.every(20000, () => { tick(); });
  }

  // Herdr's own tab menu (Rename, New tab, Close), with Close going through closeTab, then when
  // closing asks: Herdr's Settings have no place for that, and a mod can't add one.
  renderMenu() {
    const { id, space } = props().menu;
    return menuView(this, [
      { label: "Rename", icon: "square-pen", act: () => renameWith("tab.rename", { id }), keys: shortcut(["tab.rename"]) },
      ...(givenTab(id) ? [{ label: "Reset name to automatic", icon: "square-pen", act: () => resetName("tab", id) }] : []),
      { label: "New tab", icon: "plus", act: () => run("tab.new", { space }), keys: shortcut(["tab.new"]) },
      // The move goes to the tab bar's copy (its `move:` command): this popup copy closes as a row is chosen, and
      // its unfinished work is cancelled with it, so a move run here stopped after its first step.
      { label: "Move to a new space", icon: "folder-plus", sep: true, act: () => run(`ks-tabs.move:${id}`) },
      ...moveTargets(space).map((s) => ({ label: `Move to ${spaceName(s)}`, icon: "layers", act: () => run(`ks-tabs.move:${id}:${s.id}`) })),
      { label: "Close", icon: "x", sep: true, act: () => closeTab(id), keys: shortcut(["ks-tabs.close", "tab.close"]) },
    ], "tab");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = [...enabled, "prs", "notes", "tasks"].includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // ks: a dragged tab let go: moved before or after the tab it was over (tab.move takes a 1-based index among
  // all the space's tabs, counted without it).
  dropTab(d, space, shown) {
    if (d.over == null || d.over === d.i || !space) return;
    const all = space.tabs, from = all.findIndex(x => x.id === d.id), at = all.findIndex(x => x.id === shown[d.over]?.id);
    if (from < 0 || at < 0) return;
    let to = at + (d.after ? 1 : 0);
    if (from < to) to -= 1;
    if (to !== from) run("tab.move", { id: d.id, index: to + 1 });
  }

  // ks: focus mode dims this until hovered (lib/focus.js).
  render(cx) { return dimmed(this, this.renderInner(cx)); }

  renderInner() {
    if (props()?.menu) return this.renderMenu();
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = (space?.tabs ?? []).filter(c => !closing.hiddenTab(c.id));
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const allPanes = panes();
    // ks: a tab's terminals whose Claude session can be resumed (their agent is gone; the pane shows a shell).
    const resumables = (c) => allPanes.filter((p) => p.tab === c.id && p.terminal)
      .map((p) => ({ address: p.terminal, rec: sessions.resumable(p.terminal, !p.program?.agent) })).filter((x) => x.rec);
    // ks: dragging a tab. A press arms it; after a few pixels the tab fades, a copy follows the pointer and an
    // accent bar shows where it lands (before or after the tab under the pointer); letting go moves it there.
    const dragging = this.drag?.moved ? this.drag : null;
    const bar = (id) => div().id(id).flex_none().w(3).h(24).rounded(2).bg(t.accent);
    const item = (c, i) => {
      const program = tabProgram(c), name = tabName(c, program), lost = resumables(c);
      const lifted = dragging?.i === i, over = dragging && dragging.over === i && dragging.i !== i;
      const el = h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .border(1).border_color(lifted ? alpha(t.accent, "66") : c.active ? t.border : t.chrome).when(lifted, e => e.border_dashed()).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .opacity(lifted ? 0.4 : 1).when(Boolean(dragging), e => e.cursor_grabbing())
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; this.drag = { i, id: c.id, name, x: e.position.x, moved: false, over: null, after: false }; if (e.click_count === 2) renameWith("tab.rename", { id: c.id }); })
        .on_mouse_move((e, cx) => {
          const d = this.drag;
          if (!d?.moved) return;
          const after = e.bounds && e.local_position ? e.local_position.x > e.bounds.width / 2 : false;
          if (d.over !== i || d.after !== after) { d.over = i; d.after = after; cx.notify(); }
        })
        .on_mouse_up("left", (_e, cx) => {
          const d = this.drag; this.drag = null; this.pressed = null;
          if (d?.moved) { cx.stop_propagation(); this.dropTab(d, space, shown); cx.notify(); return; }
          run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "ks-tabs", kind: "popup", width: 260, height: tabMenuHeight(c.id, space.id), props: { menu: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(name))
        // ks: a pane in this tab is zoomed (Herdr's, or ks-zen's over the window): a badge, as on the pane's header.
        .when(c.zoomed || shared("ks-zen.zoom")?.tab === c.id, el => el.child(div().id(`zoomed-${c.id}`).flex_none().h(16).px(4).flex().items_center()
          .rounded(4).bg(alpha(t.accent, "26")).text_size(10).font_semibold().text_color(t.accent).tooltip("A pane here is zoomed").child("⤢")))
        .when(lost.length > 0, el => el.child(div().id(`resume-${c.id}`).flex_none().h(18).px(6).flex().items_center().rounded(5)
          .bg(alpha(t.accent, "22")).text_size(10.5).font_semibold().text_color(t.accent).hover(s => s.bg(alpha(t.accent, "40")))
          .tooltip(`Resume ${lost.map(x => `"${sessions.label(x.rec)}"`).join(", ")} · ${sessions.nameOf(lost[0].rec)} ran here ${sessions.ago(Math.max(...lost.map(x => x.rec.at ?? 0)))}`)
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.select", { id: c.id }); for (const x of lost) sessions.resume(x.address, x.rec); })
          .child(lost.length > 1 ? `↻ Resume ${lost.length}` : "↻ Resume")))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); closeTab(c.id); }).child(svg("mods/pane/close.svg").size(12))));
      // The landing bar, on the side of the tab under the pointer.
      if (!over) return el;
      return h_flex().flex_none().items_center().gap(3).when(!dragging.after, e => e.child(bar(`drop-${c.id}`))).child(el).when(dragging.after, e => e.child(bar(`drop-${c.id}`)));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    // Herdr's own Files / Changes switch, and ks-settings' choice of panel buttons (lib/prefs.js).
    const buttons = pref("panelButtons") ?? [];
    const enabled = (shared("workspace.panels") ?? ["files", "changes"]).filter(id => buttons.includes(id));
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", (_e, cx) => { const d = this.drag; this.pressed = null; this.drag = null; if (d?.moved) { this.dropTab(d, space, shown); cx.notify(); } })
      .relative()
      .on_mouse_move((e, cx) => {
        const d = this.drag;
        if (!d) return;
        if (e.local_position) this.ptr = e.local_position;
        if (!d.moved && Math.abs(e.position.x - d.x) > 5) d.moved = true;
        if (d.moved) cx.notify();
      })
      .on_key_down((e, cx) => { if (e.key === "escape" && this.drag) { this.drag = null; this.pressed = null; cx.notify(); } })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().children(shown.map(item)))
      // ks: the dragged tab's copy, beside the pointer.
      .when(Boolean(dragging && this.ptr), el => el.child(h_flex().absolute().left(this.ptr.x + 12).top(6).h(29).px(10).items_center().rounded(7)
        .border_1().border_color(t.accent).bg(t.raised).shadow_md().text_size(12.8).text_color(t.foreground).opacity(0.95)
        .child(div().max_w(170).truncate().child(dragging.name))))
      .when(closing.pending().length > 0, el => {
        const list = closing.pending(), last = list[list.length - 1], left = Math.max(0, Math.ceil((last.until - Date.now()) / 1000));
        return el.child(h_flex().id("undo-close").flex_none().h(24).px(8).gap(6).items_center().rounded(6)
          .bg(alpha(t.accent, "1f")).text_size(11.5).text_color(t.accent).hover(s => s.bg(alpha(t.accent, "3a")))
          .tooltip(list.length > 1 ? `${list.length} closing: ${list.map(e => `${e.kind} ${e.name}`).join(", ")}. ⌘⇧T undoes the latest.` : "⌘⇧T")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); closing.undo(last.key); })
          .child(div().font_semibold().child("↶ Undo"))
          .child(div().max_w(160).truncate().child(`${last.kind} ${last.name}`))
          .child(div().text_color(t.dim).child(`${left}s`)));
      })
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      // ks: open pull requests for the session's worktrees (ks-prs).
      .when(buttons.includes("prs"), el => el.child(panelButton("prs", "PRs", "mods/ks-changes/changes.svg")))
      // ks: a scratchpad per space that outlives the space (ks-notes).
      .when(buttons.includes("notes"), el => el.child(panelButton("notes", "Notes", "mods/ks-notes/note.svg")))
      // ks: a kanban board and a Today list (ks-tasks).
      .when(buttons.includes("tasks"), el => el.child(panelButton("tasks", (shared("ks-tasks.proposed") ?? 0) > 0 ? `Tasks · ${shared("ks-tasks.proposed")} new` : "Tasks", "mods/ks-tasks/task.svg")))
      // ks: every ks setting in one panel (ks-settings).
      .child(button("ks-settings", "⚙", () => openOverlay({ mod: "ks-settings", kind: "dialog", width: 860, height: 620 })))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/ks-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/ks-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/ks-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
