// ks-chat: a chat panel over the bottom of the terminals, in front of the agent's own input box. It writes to the
// agent of the focused pane: straight away, or through a queue that sends one message each time the agent goes
// idle. Enter sends, or queues when messages already wait. History (what you sent it), Queue and Presets are
// drawers that open above the bar; two pinned presets sit above the box. Messages and presets can hold placeholders ({branch}, {pr}...), filled when sent.
//
// It floats in the ks layout over the bottom of `work-main` (the terminals, and under them the `chat-pad` block).
// Open, it sizes chat-pad so the terminals end just below the agent's own input box: the panel covers that box,
// not the agent's output. It shows only while the shown tab has an agent. Closed, it is a small Chat button at the
// bottom right, chat-pad hides and the agent's input box is back; the queue keeps sending. cmd-shift-i (keys.json: ks-chat.toggle), Chat in an
// agent pane's header or Chat in the status bar opens it. The chat-pad block is this mod too, with { pad: true }:
// it draws nothing.
// Saved in shared state "ks-chat" ({ agents: { <address>: { queue, history, auto, waiting } }, presets }),
// open or closed in "ks-chat.open". The rules are model.js (pure, tested in node); this file draws and sends.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { agents, terminals, focused, panes, spaces, theme, shared, setShared, nextCommand, hc, exec, checking, layout, run, settings, props, openOverlay, terminalRows, window, appHome } from "herdr";
import { onPasteImage, attachRow, addPaths, imageLines } from "./lib/attach.js";
import { alpha } from "./lib/color.js";
import * as M from "./model.js";
import { pref } from "./lib/prefs.js";

const DATA = "ks-chat", OPEN = "ks-chat.open", WORK = "ks-chat.work";
const PAD = "chat-pad";
// Settings (ks-settings › Chat, lib/prefs.js). Cover rows: the agent's own input box (Claude Code: its frame, the
// prompt line and the status line under it), in terminal rows; the panel covers that much of the terminal and
// chat-pad makes room for the rest of it.
const num = (k, d, lo, hi) => Math.min(hi, Math.max(lo, Number(pref(k)) || d));
// Where the agent's own input box starts, counted in rows up from the bottom of its screen: Claude Code draws a rule,
// the ❯ prompt line(s), a rule, then its status lines (more of them while subagents or shells run). The last ❯ line
// with a rule right above it is the box. null when the screen doesn't look like that (another agent, a dialog).
const window_hidden = () => window()?.visible === false;
const RULE = /^\s*[─━]{8,}/, PROMPT = /^\s*[❯>]\s?/;
function inputRows(address) {
  const head = terminalRows(address, 0, 1);
  if (!head?.total) return null;
  const n = Math.min(80, head.total), r = terminalRows(address, head.total - n, n);
  if (!r?.rows?.length) return null;
  const lines = r.rows.map((row) => row.cells.map((c) => c.text || " ").join(""));
  for (let i = lines.length - 1; i > 0; i--) {
    if (PROMPT.test(lines[i]) && RULE.test(lines[i - 1])) return lines.length - (i - 1);
  }
  return null;
}
const fs = (n) => Math.round(n * num("chatTextSize", 12, 9, 20) / 12 * 10) / 10;
const base = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop();
const stop = (_e, cx) => cx.stop_propagation();

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) { const f = findNode(c, id); if (f) return f; }
  return null;
}

export default class Chat extends View {
  init(_props, cx) {
    if (props()?.pad) return;
    this.box = TextareaState.new({ placeholder: "Message the agent…   (shift-Enter: new line · ⌘V pastes a picture)", rows: 2 });
    this.rows = num("chatBoxRows", 2, 1, 8);
    this.box.set_auto_grow(this.rows, Math.max(this.rows, 8));
    this.box.on("submit", (e, cx) => this.submit(e, cx));
    this.box.on("change", (_e, cx) => cx.notify());
    this.box.on("focus", (_e, cx) => { this.boxFocused = true; cx.notify(); });
    onPasteImage(this.box, (a, cx) => { this.images.push(a); cx.notify(); }, (on, cx) => { this.pasting = on; cx.notify(); });
    this.box.on("blur", (_e, cx) => { this.boxFocused = false; cx.notify(); });
    this.panelH = 0;     // the panel's height, in layout px
    this.pad = null;     // chat-pad as last set: null hidden, else its px
    this.presetName = InputState.new({ placeholder: "Preset name" });
    this.presetName.on("submit", (_e, cx) => this.savePreset(cx));
    this.naming = false;
    this.images = [];    // pictures pasted or dropped into the box, sent as their paths
    this.covers = {};    // address -> rows of its input box, as last read from its screen (Auto)
    this.drawers = {};   // address -> { history, queue, presets }: open drawers, this run only
    this.vars = {};      // address -> { branch, cwd, repo, ticket, pr, at, prAt }
    this.sending = {};   // address -> true while a send is out
    this.outbox = {};    // address -> the last send from the box, so quick ones go one after the other
    this.note = null;    // { text, error } under the box, for a moment
    this.mods = {};      // modifier keys held, from the box's focus path
    this.target = null;  // the agent written to
    this.wasOpen = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle") this.setOpen(!this.isOpen());
        else if (c === "open") this.setOpen(true);
        else if (c === "close") this.setOpen(false);
        else this.command(String(c ?? ""), cx);
        cx.notify();
      }
    });
    cx.timer.every(1500, (cx) => this.drain(cx));
    // While open, follow the agent's input box: it grows and moves (subagents and shells listed under it).
    cx.timer.every(700, (cx) => this.followInput(cx));
    // Agents closed for good: their record goes (a terminal resumed after a reboot keeps its address).
    cx.timer.every(60000, () => this.prune());
  }

  prune() {
    const data = this.data(), live = terminals();
    if (!live.length || !data.agents) return;
    const alive = new Set(live.map((x) => x.address));
    const keep = Object.fromEntries(Object.entries(data.agents).filter(([address]) => alive.has(address)));
    if (Object.keys(keep).length !== Object.keys(data.agents).length) this.save({ ...data, agents: keep });
  }

  // ---- State ----------------------------------------------------------------------------------------------------------
  data() { return shared(DATA) ?? {}; }
  save(data) { setShared(DATA, data); }
  isOpen() { return shared(OPEN) === true; }
  setOpen(on) {
    setShared(OPEN, on);
    if (!on) { this.box.blur(); const a = this.agentNow(); if (a?.pane) run("pane.focus", { pane: a.pane }); }
  }
  change(address, fn) { this.save(M.withAgent(this.data(), address, fn, pref("chatAutoSend") !== false)); }
  record(address) { return M.agentOf(this.data(), address, pref("chatAutoSend") !== false); }
  presets() { return M.presetsOf(this.data()); }
  setPresets(list) { this.save({ ...this.data(), presets: list }); }

  // The agent written to: one in the shown tab, or none. The focused pane's, else the last one written to while it
  // is in this tab, else the tab's first.
  agentNow() {
    const f = focused(), A = agents().filter((a) => a.tab === f?.tab);
    const here = f?.terminal && A.find((a) => a.address === f.terminal);
    if (here) this.target = here.address;
    else if (!A.some((a) => a.address === this.target)) this.target = A[0]?.address ?? null;
    return A.find((a) => a.address === this.target) ?? null;
  }

  // Each agent's own reading, so switching tabs never borrows another agent's box size.
  followInput(cx) {
    if (!this.isOpen() || !this.target || pref("chatCoverRows") !== "auto" || window_hidden()) return;
    const rows = inputRows(this.target);
    if (rows != null && rows !== this.covers[this.target]) { this.covers[this.target] = rows; cx.notify(); }
  }
  coverRows() {
    const p = pref("chatCoverRows");
    if (p !== "auto") return num("chatCoverRows", 5, 0, 30);
    // Not read yet for this agent (just switched to it): read it now rather than wait for the timer.
    if (this.target && this.covers[this.target] == null) this.covers[this.target] = inputRows(this.target) ?? undefined;
    return Math.min(30, this.covers[this.target] ?? 5);
  }

  // chat-pad: as tall as the panel less what it covers of the terminal (the agent's input box), or hidden.
  syncPad(show) {
    const s = settings(), rows = (Number(s.font_size) || 14) * 1.3 * (Number(s.terminal_line_height) || 1);
    const padY = Array.isArray(s.terminal_padding) ? Number(s.terminal_padding[1]) || 0 : 12;
    const want = show && this.panelH ? Math.max(0, Math.round(this.panelH + 12 - this.coverRows() * rows - padY)) : null;
    if (want === this.pad || (want != null && this.pad != null && Math.abs(want - this.pad) < 3)) return;
    if (want == null) run("layout.hide", { id: PAD });
    else { run("layout.resize", { id: PAD, px: want }); if (this.pad == null) run("layout.show", { id: PAD }); }
    this.pad = want;
  }

  // ---- Placeholders -----------------------------------------------------------------------------------------------------
  // The agent's branch, folder and repo (every 10 s at most) and its PR (every 60 s, and only when asked for).
  async refreshVars(address, needPr) {
    // An agent without a pane (a helper another agent started) has its folder in the core's list.
    const a = agents().find((x) => x.address === address);
    const pane = panes().find((p) => p.terminal === address);
    const cwd = pane?.cwd ?? terminals().find((x) => x.address === address)?.cwd ?? null;
    const on = (a && spaces().find((s) => s.id === a.space)?.machine) ?? undefined;
    const v = { ...(this.vars[address] ?? {}) }, now = Date.now();
    if (!v.at || now - v.at > 10000 || v.cwd !== cwd) {
      v.cwd = cwd; v.branch = pane?.branch ?? null;
      const git = (args) => (cwd ? exec("git", args, { cwd, on, timeout: 5000 }).catch(() => null) : null);
      if (!v.branch) { const b = await git(["branch", "--show-current"]); v.branch = b?.code === 0 ? b.stdout.trim() || null : null; }
      v.ticket = M.ticketOf(v.branch);
      const top = await git(["rev-parse", "--show-toplevel"]);
      v.repo = top?.code === 0 ? base(top.stdout.trim()) : (cwd ? base(cwd) : null);
      v.at = now;
    }
    if (needPr && v.cwd && (!v.prAt || now - v.prAt > 60000)) {
      const r = await exec("gh", ["pr", "view", "--json", "url", "-q", ".url"], { cwd: v.cwd, on, timeout: 15000 }).catch(() => null);
      v.pr = r?.code === 0 ? r.stdout.trim() || null : null;
      v.prAt = now;
    }
    this.vars[address] = v;
    return v;
  }

  // Fills a message for `address`, fetching what it needs. { text, missing }.
  async filled(address, text) {
    if (!M.hasPlaceholders(text)) return { text, missing: [] };
    const v = await this.refreshVars(address, M.usedPlaceholders(text).includes("pr"));
    return M.fill(text, v);
  }

  // ---- Sending -----------------------------------------------------------------------------------------------------------
  // Sends `text` (and `images`, as their paths after it) to the agent now. `id`: a queued message it takes out of
  // the queue. Returns true when it went.
  async sendNow(address, text, from, id, cx, images = []) {
    if (!address || this.sending[address]) return false;
    this.sending[address] = true; cx.notify();
    try {
      const f = await this.filled(address, text);
      if (f.missing.length) {
        const why = `No value for ${f.missing.map((k) => `{${k}}`).join(", ")}`;
        if (id) this.change(address, (a) => M.markStuck(a, id, why));
        this.flash(why, true, cx);
        return false;
      }
      const full = (f.text + imageLines(images)).trim();
      const r = await hc(["send", address, full]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) { this.flash(`Couldn't send: ${(r.stderr || r.stdout || "").trim().slice(0, 160)}`, true, cx); return false; }
      this.change(address, (a) => M.sent(a, { id, text: full, from, at: Date.now() }, num("chatHistoryMax", 200, 10, 2000)));
      return true;
    } finally {
      this.sending[address] = false; cx.notify();
    }
  }

  // Every agent's queue: the next message goes out once its agent is idle (model.step says when).
  drain(cx) {
    const data = this.data(), list = agents();
    let core = null; // terminals(): agents without a pane too (helpers an agent started)
    for (const [address, raw] of Object.entries(data.agents ?? {})) {
      if (!raw?.queue?.length && !raw?.waiting) continue;
      if (this.sending[address]) continue;
      let status = list.find((a) => a.address === address)?.status;
      if (!status) { core ??= terminals(); status = core.find((x) => x.address === address)?.status; }
      if (!status) continue;
      const agent = this.record(address);
      const s = M.step(agent, status, Date.now());
      if (JSON.stringify(s.agent.waiting) !== JSON.stringify(agent.waiting)) this.change(address, (a) => ({ ...a, waiting: s.agent.waiting }));
      if (!s.send) continue;
      const item = s.send;
      this.sending[address] = true;
      cx.spawn(async (cx) => {
        try {
          const f = await this.filled(address, item.text);
          if (f.missing.length) { this.change(address, (a) => M.markStuck(a, item.id, `No value for ${f.missing.map((k) => `{${k}}`).join(", ")}`)); return; }
          // It goes only if the agent is still calm when it lands: `--if idle` for an idle one. "done" (it finished
          // while nobody looked) is a status of its own that `--if` can't name, so that one is checked just before.
          const now = terminals().find((x) => x.address === address)?.status ?? status;
          if (!M.calm(now)) return;
          const full = (f.text + imageLines(item.images)).trim();
          const r = await hc(["send", ...(now === "idle" ? ["--if", "idle"] : []), address, full]).catch((e) => ({ code: 1, stderr: String(e) }));
          if (r.code === 0) this.change(address, (a) => M.sent(a, { id: item.id, text: full, from: "queue", at: Date.now() }, num("chatHistoryMax", 200, 10, 2000)));
        } finally {
          this.sending[address] = false; cx.notify();
        }
      });
    }
  }

  // Enter sends now, even while the agent works, or queues when messages already wait (model.enterQueues). ⌘Enter does
  // the other one. shift-Enter is a new line. The box has already put the new line in on Enter.
  submit(e, cx) {
    if (e?.shift || this.mods.shift) return;
    let text = this.box.value();
    if (!e?.secondary) {
      const at = this.box.selected_range()?.start ?? text.length;
      if (text[at - 1] === "\n") text = text.slice(0, at - 1) + text.slice(at);
    }
    const a = this.agentNow(), other = Boolean(e?.secondary || this.mods.platform);
    const queues = Boolean(a) && M.enterQueues(this.record(a.address), a.status);
    // Nothing to send: queueBox takes the new line back out.
    if (!a || (!text.trim() && !this.images.length) || queues !== other) this.queueBox(text, cx);
    else this.sendBox(text, cx);
  }
  // Queue: an idle agent with nothing queued gets it at once (the queue would send it next anyway);
  // otherwise it waits its turn behind the others, or until the agent is idle.
  queueBox(text, cx) {
    const a = this.agentNow();
    if (!a || (!text.trim() && !this.images.length)) { this.box.set_value(text.replace(/\n+$/, "")); return; }
    if (this.goesNow(a)) { this.sendBox(text, cx); return; }
    this.change(a.address, (x) => M.enqueue(x, text, "typed", this.images));
    this.setDrawers(a.address, { queue: true });
    this.box.set_value(""); this.images = []; cx.notify();
  }
  // Which drawers are open, per agent, for this run only (not saved): switching agents shows each as you left it.
  // An agent not opened yet starts with them closed, Queue open when messages wait.
  drawersOf(address, rec) {
    return this.drawers[address] ?? { history: false, queue: rec.queue.length > 0, presets: false };
  }
  setDrawers(address, patch) {
    this.drawers[address] = { ...this.drawersOf(address, this.record(address)), ...patch };
  }
  // With Send queue when idle off for this agent, Queue always queues: nothing goes until you send it.
  goesNow(a) { const r = this.record(a.address); return r.auto && !r.queue.length && M.calm(a.status) && !this.sending[a.address]; }
  sendBox(text, cx) {
    const a = this.agentNow();
    if (!a || (!text.trim() && !this.images.length)) return;
    // The pictures pasted or dropped in go as their paths after the text (Claude Code opens them from there).
    const images = this.images;
    this.box.set_value(""); this.images = [];
    // One typed while another is still going out waits for it, rather than coming back into the box.
    const before = this.outbox[a.address];
    let done;
    this.outbox[a.address] = new Promise((r) => { done = r; });
    cx.spawn(async (cx) => {
      let ok = false;
      try { await before; ok = await this.sendNow(a.address, text.trim(), "typed", null, cx, images); } finally { done(); }
      if (ok) return;
      // It didn't go: back into the box, before anything typed since.
      const since = this.box.value();
      this.box.set_value(since.trim() ? `${text}\n${since}` : text); this.images = [...images, ...this.images]; cx.notify();
    });
  }
  flash(text, error, cx) {
    this.note = { text, error, until: Date.now() + 5000 };
    cx.notify();
    cx.timer.after(5200, (cx) => cx.notify());
  }
  savePreset(cx) {
    const text = this.box.value().trim();
    if (!text) { this.flash("Write the preset's text in the box first", true, cx); return; }
    this.setPresets(M.addPreset(this.presets(), this.presetName.value(), text));
    this.presetName.set_value(""); this.naming = false; this.box.set_value(""); cx.notify();
  }

  // `queue:<text>` / `send:<text>` from keys.json or `herdr-app do ks-chat.queue:<text>`: to the focused agent, or
  // to another with `@t7 ` before the text. Lets a script or an agent line up follow-ups.
  command(c, cx) {
    const m = c.match(/^(queue|send):([\s\S]*)$/);
    if (!m) return;
    let text = m[2], address = null;
    const at = text.match(/^@(\S+)\s+([\s\S]*)$/);
    if (at) { address = at[1]; text = at[2]; }
    address ??= this.agentNow()?.address;
    if (!address || !text.trim()) return;
    if (m[1] === "queue") this.change(address, (x) => M.enqueue(x, text, "command"));
    else cx.spawn(async (cx) => this.sendNow(address, text.trim(), "command", null, cx));
  }

  // ---- Drawing ----------------------------------------------------------------------------------------------------------
  // As wide as the terminals: the status bar's width (it reports it, in window px: zoom scales every size here),
  // less the side panel when shown, the work area's padding and this float's 12 px inset on each side.
  width() {
    const z = settings().zoom || 1;
    let w = (shared(WORK) ?? 1400) / z;
    const panel = findNode(layout(), "panel");
    if (panel && !panel.hidden) w -= (panel.size?.px ?? 368) + 8;
    return Math.max(420, Math.floor(w - 16 - 26));
  }

  render(cx) {
    if (props()?.pad) return div();
    const a = this.agentNow(), open = this.isOpen() && Boolean(a);
    // Layout commands wait for the render to finish.
    if (open || this.pad != null) cx.spawn(async () => this.syncPad(open));
    if (!open) {
      this.wasOpen = false;
      if (!a || pref("chatButton") === false) return div();
      // Closed: a small button at the bottom right of the terminals opens it, with how many messages wait.
      const t = theme(), queued = this.record(a.address).queue.length;
      return h_flex().id("open-chat").h(fs(26)).px(10).gap(7).items_center().text_size(fs(11.5)).cursor_pointer()
        .text_color(t.muted).hover((s) => s.text_color(t.foreground)).tooltip("Chat with this agent: history, queue, presets (⌘⇧I)")
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => { cx.stop_propagation(); this.setOpen(true); cx.notify(); })
        .child(div().text_color(t.accent).child("✎")).child(div().text_color(t.foreground).child("Chat"))
        .when(queued > 0, (e) => e.child(div().text_color(t.accent).child(`${queued} queued`)))
        .child(div().text_color(t.dim).child("⌘⇧I"));
    }
    // The box takes the keyboard once the panel is on screen (focusing before it's drawn does nothing).
    if (!this.wasOpen) { this.wasOpen = true; cx.timer.after(60, (cx) => { this.box.focus(); cx.notify(); }); }
    const t = theme();
    const rows = num("chatBoxRows", 2, 1, 8);
    if (rows !== this.rows) { this.rows = rows; cx.spawn(async (cx) => { this.box.set_auto_grow(rows, Math.max(rows, 8)); cx.notify(); }); }
    const mono = settings().font_family ?? "JetBrains Mono";
    const rec = a ? this.record(a.address) : M.emptyAgent();
    const d = this.drawersOf(a.address, rec);

    // primary: solid accent. soft: a solid tint of it (fill and border alike), the same size to the eye.
    const btn = (id, label, act, { on = false, tip = null, primary = false, soft = false, w = null } = {}) => div().id(id).h(fs(24)).px(9).flex().flex_none().items_center().justify_center().rounded(6).border_1()
      .when(w != null, (e) => e.w(w))
      .text_size(fs(11)).cursor_pointer().on_mouse_down("left", stop)
      .border_color(primary ? t.accent : soft ? alpha(t.accent, "33") : on ? alpha(t.accent, "88") : (t.input ?? t.border))
      .bg(primary ? t.accent : soft ? alpha(t.accent, "33") : on ? alpha(t.accent, "22") : t.background)
      .text_color(primary ? (t.accent_foreground ?? t.background) : soft || on ? t.accent : t.foreground)
      .hover((s) => s.bg(primary ? t.accent : soft ? alpha(t.accent, "4d") : t.hover))
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .on_click((_e, cx) => { cx.stop_propagation(); act(cx); }).child(label);
    const icon = (id, glyph, tip, act, tone = t.muted) => div().id(id).size(fs(22)).flex().flex_none().items_center().justify_center().rounded(5)
      .text_size(fs(12)).text_color(tone).cursor_pointer().tooltip(tip).on_mouse_down("left", stop)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); act(cx); }).child(glyph);
    const drawer = (id, title, sub, close, body, extra = null, grow = 1) => v_flex().id(id).flex_1().min_w(0).h_full().border_r(1).border_color(t.border)
      .child(h_flex().h(fs(30)).flex_none().px(10).gap(8).items_center().text_size(fs(11))
        .child(div().font_semibold().child(title)).child(div().text_color(t.muted).truncate().child(sub))
        .child(div().flex_1()).when(Boolean(extra), (e) => e.child(extra))
        .child(icon(`${id}-x`, "×", `Hide ${title.toLowerCase()}`, close)))
      .child(v_flex().id(`${id}-list`).flex_1().min_h(0).px(6).pb(6).gap(3).overflow_y_scrollbar().children(body));

    const addr = a.address;
    const setDrawer = (k, cx) => { this.setDrawers(addr, { [k]: !d[k] }); cx?.notify(); };
    const status = a.status === "done" ? "idle" : a.status;
    const tone = { working: t.working, blocked: t.blocked, idle: t.idle ?? t.dim }[status] ?? t.dim;
    const vars = this.vars[addr] ?? {};
    if ((!this.vars[addr] || Date.now() - (vars.at ?? 0) > 10000) && !this.fetching) {
      this.fetching = true;
      cx.spawn(async (cx) => { try { await this.refreshVars(addr, M.usedPlaceholders(this.box.value()).includes("pr")); } finally { this.fetching = false; cx.notify(); } });
    }

    // History, newest first: click a row to put it back in the box; ↻ queues it again.
    const history = [...rec.history].reverse().map((h) => h_flex().id(`h-${h.id}`).gap(8).px(6).py(4).items_start().rounded(5).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip("Put it back in the box")
      .on_click((_e, cx) => { this.box.set_value(h.text); this.box.focus(); cx.notify(); })
      .child(div().flex_none().w(62).text_size(fs(10.5)).text_color(t.dim).child(M.when(h.at)))
      .child(div().flex_1().min_w(0).text_size(fs(11.5)).child(h.text.length > 400 ? h.text.slice(0, 400) + "…" : h.text))
      .child(div().flex_none().text_size(fs(10)).text_color(t.dim).child(h.from ?? ""))
      .child(icon(`hq-${h.id}`, "↻", "Queue it again", () => this.change(addr, (x) => M.enqueue(x, h.text, "history")))));
    if (!history.length) history.push(div().p(8).text_size(fs(11.5)).text_color(t.muted).child("Nothing sent to this agent from here yet."));

    // The queue: the first is next. ↑ ↓ reorder, → sends it now, ✎ takes it back into the box, × drops it.
    const why = M.step(rec, a.status, Date.now()).why;
    const queue = rec.queue.map((q, i) => {
      const next = i === 0;
      const sub = q.stuck ? q.stuck : next ? ({ paused: "next · paused", "needs you": "next · the agent needs you first", working: "next · when it's idle", "waiting for its turn to end": "next · after this turn" }[why] ?? "next") : (q.from ?? "");
      const preview = M.hasPlaceholders(q.text) ? M.fill(q.text, vars).text : null;
      return h_flex().id(`q-${q.id}`).gap(6).px(6).py(5).items_start().rounded(6).border_1()
        .border_color(q.stuck ? alpha(t.blocked, "88") : next ? alpha(t.accent, "66") : t.border).bg(next ? alpha(t.accent, "14") : t.background)
        .child(div().flex_none().w(14).text_size(fs(11)).text_color(t.muted).child(String(i + 1)))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .when(Boolean(q.text), (e) => e.child(div().text_size(fs(11.5)).child(q.text)))
          .when(Boolean(q.images?.length), (e) => e.child(attachRow(q.images, t, `qi-${q.id}`, { onRemove: (img) => this.change(addr, (x) => M.dropImage(x, q.id, img.id)) })))
          .when(Boolean(preview) && preview !== q.text, (e) => e.child(div().text_size(fs(10.5)).text_color(t.muted).child(`sends as: ${preview}`)))
          .child(div().text_size(fs(10)).text_color(q.stuck ? t.blocked : next ? t.accent : t.dim).child(sub)))
        .child(icon(`qu-${q.id}`, "↑", "Move up", () => this.change(addr, (x) => M.move(x, q.id, -1))))
        .child(icon(`qd-${q.id}`, "↓", "Move down", () => this.change(addr, (x) => M.move(x, q.id, 1))))
        .child(icon(`qs-${q.id}`, "→", "Send this now", (cx) => cx.spawn(async (cx) => this.sendNow(addr, q.text, "queue", q.id, cx, q.images ?? []))))
        .child(icon(`qe-${q.id}`, "✎", "Edit: back into the box, with its pictures", (cx) => { this.change(addr, (x) => M.removeQueued(x, q.id)); this.box.set_value(q.text); this.images = [...this.images, ...(q.images ?? [])]; this.box.focus(); cx.notify(); }))
        .child(icon(`qx-${q.id}`, "×", "Remove", () => this.change(addr, (x) => M.removeQueued(x, q.id))));
    });

    // Presets: ★ pins one above the box (two at most), + queues it, → sends it now.
    const presets = this.presets().map((p) => h_flex().id(`p-${p.id}`).gap(4).px(4).py(3).items_center().rounded(6).hover((s) => s.bg(t.hover))
      .child(icon(`pp-${p.id}`, p.pinned ? "★" : "☆", p.pinned ? "Unpin" : "Pin above the box (two at most)", () => this.setPresets(M.togglePin(this.presets(), p.id)), p.pinned ? t.working : t.dim))
      .child(v_flex().flex_1().min_w(0).id(`pt-${p.id}`).cursor_pointer().tooltip("Put it in the box")
        .on_click((_e, cx) => { this.box.set_value(p.text); this.box.focus(); cx.notify(); })
        .child(div().text_size(fs(11.5)).font_medium().truncate().child(p.name))
        .child(div().text_size(fs(10.5)).text_color(t.muted).truncate().child(p.text)))
      .child(icon(`pq-${p.id}`, "+", "Queue it", () => this.change(addr, (x) => M.enqueue(x, p.text, `preset: ${p.name}`))))
      .child(icon(`ps-${p.id}`, "→", "Send it now", (cx) => cx.spawn(async (cx) => this.sendNow(addr, p.text, `preset: ${p.name}`, null, cx))))
      .child(icon(`px-${p.id}`, "×", "Delete preset", () => this.setPresets(M.removePreset(this.presets(), p.id)))));
    const presetExtra = this.naming
      ? h_flex().gap(4).items_center().child(div().w(130).text_size(fs(11)).child(Input.new(this.presetName)))
        .child(btn("pn-save", "Save", (cx) => this.savePreset(cx)))
      : btn("pn-new", "+ From box", (cx) => { this.naming = true; this.presetName.focus(); cx.notify(); }, { tip: "Save what's in the box as a preset" });

    const drawers = [];
    if (d.history) drawers.push(drawer("dh", "History", `${rec.history.length} sent to this agent`, (cx) => setDrawer("history", cx), history));
    // An empty queue keeps its drawer shut, so the panel stays small; queueing opens it again.
    const queueOpen = d.queue && rec.queue.length > 0;
    if (queueOpen) drawers.push(drawer("dq", "Queue", rec.auto ? "one message each time it goes idle" : "paused",
      (cx) => setDrawer("queue", cx), queue, rec.queue.length ? btn("q-next", "Send next", (cx) => cx.spawn(async (cx) => this.sendNow(addr, rec.queue[0].text, "queue", rec.queue[0].id, cx, rec.queue[0].images ?? [])), { tip: "Send the first one now" }) : null));
    if (d.presets) drawers.push(drawer("dp", "Presets", "", (cx) => setDrawer("presets", cx), presets, presetExtra));

    const pinned = this.presets().filter((p) => p.pinned).sort((x, y) => (x.pinnedAt ?? 0) - (y.pinnedAt ?? 0)).map((p) => {
      const shown = M.hasPlaceholders(p.text) ? M.fill(p.text, vars).text : "";
      return h_flex().id(`pin-${p.id}`).h(fs(24)).px(10).gap(6).flex_none().items_center().rounded(12).border_1().border_color(t.border).bg(t.background)
        .text_size(fs(11)).cursor_pointer().hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
        .tooltip(`Queue: ${p.text}   (⌘-click sends now)`)
        .on_click((e, cx) => {
          cx.stop_propagation();
          if (e?.modifiers?.platform) cx.spawn(async (cx) => this.sendNow(addr, p.text, `preset: ${p.name}`, null, cx));
          else if (this.goesNow(a)) cx.spawn(async (cx) => this.sendNow(addr, p.text, `preset: ${p.name}`, null, cx));
          else { this.change(addr, (x) => M.enqueue(x, p.text, `preset: ${p.name}`)); this.setDrawers(addr, { queue: true }); }
        })
        .child(div().text_color(t.working).child("★")).child(div().font_medium().child(p.name))
        .when(Boolean(shown), (e) => e.child(div().max_w(320).truncate().text_color(t.muted).child(shown)));
    });

    const draft = this.box.value();
    const preview = M.hasPlaceholders(draft) ? M.fill(draft, vars) : null;
    const note = this.note && Date.now() < this.note.until ? this.note : null;
    const sendingNow = Boolean(this.sending[addr]);

    // The float would take a press anywhere on it as a drag: every press stays here, so the box can be clicked into.
    return v_flex().id("root").w(this.width()).text_color(t.foreground)
      .on_mouse_down("left", stop)
      .on_drop((e, cx) => cx.spawn(async (cx) => { const list = await addPaths(e.paths ?? []); this.images.push(...list.map((x) => ({ ...x, path: `${appHome()}/${x.rel}` }))); cx.notify(); }))
      .on_size_change((size, cx) => { const h = size.height / (settings().zoom || 1); if (Math.abs(h - this.panelH) > 2) { this.panelH = h; cx.notify(); } })
      .on_modifiers_changed((e, _cx) => { this.mods = e.modifiers ?? {}; })
      .on_key_down((e, cx) => {
        if (e.key === "escape") { cx.stop_propagation(); this.setOpen(false); }
      })
      .when(drawers.length > 0, (el) => el.child(h_flex().h(num("chatDrawerHeight", 216, 120, 600)).border_b(1).border_color(t.border).children(drawers)))
      // The bar: drawer switches, who it writes to, auto-send.
      .child(h_flex().h(fs(36)).px(8).gap(6).items_center()
        .child(btn("t-history", `History ${rec.history.length}`, (cx) => setDrawer("history", cx), { on: d.history }))
        .child(btn("t-queue", `Queue ${rec.queue.length}`, (cx) => { if (rec.queue.length) setDrawer("queue", cx); }, { on: queueOpen, tip: rec.queue.length ? null : "Nothing queued" }))
        .child(btn("t-presets", "Presets", (cx) => setDrawer("presets", cx), { on: d.presets }))
        .child(div().w(1).h(16).mx(4).bg(t.border))
        .child(div().text_size(fs(11)).text_color(t.muted).child(`to`))
        .child(div().size(7).flex_none().rounded(4).bg(tone))
        .child(div().text_size(fs(11)).truncate().min_w(0).child(`${a.space_name} · ${a.pane_name || a.title || addr}`))
        .child(div().text_size(fs(11)).flex_none().text_color(t.muted).child(status))
        .child(div().flex_1())
        .child(div().text_size(fs(11)).flex_none().text_color(t.muted).child("Send queue when idle"))
        .child(btn("auto", rec.auto ? "On" : "Off", () => this.change(addr, (x) => ({ ...x, auto: !x.auto })), { on: rec.auto, tip: "Each time this agent goes idle, the next queued message goes" }))
        .child(icon("settings", "⚙", "Chat panel settings: text size, presets…", () => openOverlay({ mod: "ks-settings", kind: "dialog", width: 860, height: 620, props: { section: "chat" } })))
        .child(icon("close", "⌄", "Close (Esc, ⌘⇧I): back to the agent's own input", () => this.setOpen(false))))
      // Pinned presets, the box, placeholders and the send buttons.
      .child(v_flex().px(10).pb(10).gap(6)
        .when(pinned.length > 0, (el) => el.child(h_flex().gap(6).items_center().children(pinned)))
        .when(this.images.length > 0 || Boolean(this.pasting), (el) => el.child(h_flex().gap(8).items_center()
          .child(attachRow(this.images, t, "chat-img", { onRemove: (x, cx) => { this.images = this.images.filter((y) => y.id !== x.id); cx.notify(); } }))
          .when(Boolean(this.pasting), (e) => e.child(div().text_size(fs(11)).text_color(t.muted).child("Pasting the picture…")))))
        .child(div().id("box").w_full().rounded(6).border_1().border_color(this.boxFocused ? t.accent : (t.input ?? t.border)).cursor_text()
          .on_click((_e, cx) => { this.box.focus(); cx.notify(); }).bg(t.surface ?? t.background).px(8).py(6)
          .child(Textarea.new(this.box).w_full().text_size(fs(12.5)).font_family(mono).text_color(t.foreground)))
        .when(Boolean(preview), (el) => el.child(div().text_size(fs(11)).text_color(preview.missing.length ? t.blocked : t.muted)
          .child(preview.missing.length ? `No value yet for ${preview.missing.map((k) => `{${k}}`).join(", ")}` : `Sends as: ${preview.text}`)))
        .when(Boolean(note), (el) => el.child(div().text_size(fs(11)).text_color(note.error ? t.blocked : t.muted).child(note.text)))
        .child(h_flex().gap(5).items_center()
          .child(div().text_size(fs(10.5)).text_color(t.dim).child("Insert"))
          .children(M.PLACEHOLDERS.map((p) => div().id(`ph-${p.key}`).px(7).h(fs(24)).flex().items_center().rounded(6).border_1()
            .border_color(alpha(t.accent, "55")).bg(alpha(t.accent, "14")).text_size(fs(10.5)).text_color(t.accent).cursor_pointer()
            .on_mouse_down("left", stop).tooltip(`${p.about}${vars[p.key] ? `, now: ${vars[p.key]}` : ""}`)
            .on_click((_e, cx) => { cx.stop_propagation(); this.box.replace(`{${p.key}}`); this.box.focus(); cx.notify(); })
            .child(`{${p.key}}`)))
          .child(div().flex_1())
          .child(div().text_size(fs(10.5)).text_color(t.dim).child(M.enterQueues(rec, a.status) ? "Enter queues · ⌘Enter sends now" : "Enter sends now · ⌘Enter queues"))
          .child(btn("send", sendingNow ? "Sending…" : "Send now", (cx) => this.sendBox(this.box.value(), cx), { tip: "At once, past anything queued", w: fs(84), soft: true }))
          .child(btn("queue", "Queue", (cx) => this.queueBox(this.box.value(), cx), { primary: true, w: fs(84) }))));
  }
}
