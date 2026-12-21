// ks-orch (experimental): the orchestrator view. One agent is the lead; under it, the agents and terminals it started
// (their `parent` chain leads to it) and the rest of its tab. Two views of the same agents: Tree (rows with guides,
// j/k, h/l fold) and Map (cards in a tidy tree, dragged to pan). A drawer shows the chosen agent's latest output; the
// composer at the bottom sends to the chosen agent (the lead unless you click another, or start with @name).
// The layout `ks-orch` shows this alone, with a thin strip above it to drag the window by (props { strip: true }).
// The data is model.js (pure, tested in node); this file draws it.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, focused, theme, hc, checking, settings, window, props } from "herdr";
import { run } from "process";
import { alpha } from "./lib/color.js";
import * as M from "./model.js";

const load = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const stop = (_e, cx) => cx.stop_propagation();
const ICON = "mods/workspace-chrome";
// Card sizes for the Map: normal shows the latest line, compact only name and status.
const CARD = { normal: { w: 224, h: 92, gx: 28, gy: 56 }, compact: { w: 172, h: 54, gx: 20, gy: 40 } };
const READ_LINES = 60;
// An agent's Claude Code subagents: its pid's session, then that session's subagents folder, the 8 most recently
// written. Prints "DIR\t<folder>", then "<mtime>\t<id>\t<meta json>" per subagent (see model.js parseSubs).
const SUBS_SH = `s="$HOME/.claude/sessions/$1.json"; [ -f "$s" ] || exit 0
id=$(sed -n 's/.*"sessionId":"\\([^"]*\\)".*/\\1/p' "$s"); cwd=$(sed -n 's/.*"cwd":"\\([^"]*\\)".*/\\1/p' "$s")
[ -n "$id" ] || exit 0
d="$HOME/.claude/projects/$(printf %s "$cwd" | tr -c 'A-Za-z0-9' '-')/$id/subagents"
printf 'DIR\\t%s\\n' "$d"
cd "$d" 2>/dev/null || exit 0
ls -t -- *.jsonl 2>/dev/null | head -n 8 | while IFS= read -r f; do b=\${f%.jsonl}; [ -f "$b.meta.json" ] || continue
printf '%s\\t%s\\t%s\\n' "$(stat -f %m "$f")" "$b" "$(tr -d '\\n' < "$b.meta.json")"; done`;

export default class Orch extends View {
  init(_props, cx) {
    if (props()?.strip) return;
    this.handle = cx.focus_handle();
    this.view = load("view", "tree");
    this.leadPick = load("lead", null);
    this.compact = load("compact", false);
    this.folded = new Set(load("folded", []));
    this.to = null; this.peek = null; this.sel = null; this.leadSeen = null;
    this.cam = null; this.pan = null; this.mapSize = null;
    this.out = {};   // address -> { lines, error }
    this.subs = {};  // agent address -> its Claude Code subagents (model.js parseSubs)
    this.last = {};  // address -> its latest line
    this.note = null; this.sending = false; this.picking = false; this.tickN = 0;
    this.msg = InputState.new({ placeholder: "Tell it what you want (@name picks an agent, Enter sends)" });
    this.msg.on("submit", (_e, cx) => this.send(cx));
    this.msg.on("change", (_e, cx) => this.typed(cx));
    this.outScroll = ScrollHandle.new();
    this.treeScroll = ScrollHandle.new();
    // Tab switches Tree and Map; the window would otherwise take it to move the keyboard on.
    try { cx.bind_keys([{ keystroke: "tab", action: "ks-orch-view", context: "KsOrch" }]); } catch {}
    if (checking()) return;
    // The drawer every 2 s, the cards' latest lines every 6 s; neither while the window isn't on screen.
    cx.timer.every(2000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  // ---- Data --------------------------------------------------------------------------------------------------------
  build() {
    const A = agents(), T = terminals(), P = panes();
    const lead = M.pickLead({ agents: A, terminals: T, focused: focused(), saved: this.leadPick });
    const model = M.buildModel({ lead, agents: A, terminals: T, panes: P, subs: this.subs });
    // A new lead: write to it, show it.
    if (lead !== this.leadSeen) { this.leadSeen = lead; this.to = lead; this.peek = null; this.cam = null; }
    if (!model.agents.some((n) => n.address === this.to)) this.to = lead;
    if (this.peek && !model.nodes.has(this.peek)) this.peek = null;
    return model;
  }
  shown() { return this.peek ?? this.to; }

  tick(cx) {
    if (window()?.visible === false) return;
    const model = this.model ?? this.build();
    const addr = this.shown();
    if (addr) this.read(addr, cx, true);
    if (this.tickN++ % 3 === 0) { this.readLast(model, cx); this.scanSubs(model, cx); }
  }

  // Each agent's Claude Code subagents, read from disk (they run inside the agent's process, so they're no terminals).
  scanSubs(model, cx) {
    if (this.scanning || !model?.lead) return;
    this.scanning = true;
    const list = model.agents.map((n) => n.address).slice(0, 12);
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        for (const a of list) {
          const g = await hc(["get", a]).catch(() => null);
          let pid = null;
          try { pid = JSON.parse(g?.stdout ?? "")?.foreground?.pid ?? null; } catch {}
          let subs = [];
          if (pid) {
            const r = await run("/bin/sh", ["-c", SUBS_SH, "sh", String(pid)]).catch(() => null);
            const dir = /^DIR\t(.*)$/m.exec(r?.stdout ?? "")?.[1];
            if (dir) subs = M.parseSubs(r.stdout, dir);
          }
          for (const s of subs) if (!this.last[`${a}~${s.id}`]) this.last[`${a}~${s.id}`] = s.type ?? "";
          if (JSON.stringify(subs) !== JSON.stringify(this.subs[a] ?? [])) { this.subs[a] = subs; changed = true; }
        }
      } finally { this.scanning = false; }
      if (changed) cx.notify();
    });
  }

  // The drawer's text: the last READ_LINES lines. It follows the end unless you scrolled up. A subagent's is its
  // transcript, read from disk.
  read(addr, cx, drawer) {
    if (this.reading) return;
    this.reading = true;
    const sub = this.model?.nodes.get(addr)?.sub ?? null;
    cx.spawn(async (cx) => {
      try {
        let r;
        if (sub) {
          r = await run("tail", ["-n", "200", sub.file]);
          if (r.code === 0) r = { ...r, stdout: M.transcriptLines(r.stdout, READ_LINES).join("\n") };
        } else r = await hc(["read", addr, "--lines", String(READ_LINES + 20)]);
        const before = this.out[addr];
        const got = r.code === 0 ? { lines: M.tail(r.stdout, READ_LINES) } : { lines: before?.lines ?? [], error: (r.stderr || r.stdout || "").trim() };
        if (r.code === 0) this.last[addr] = sub ? (got.lines.at(-1) ?? "") : M.lastLine(r.stdout);
        if (JSON.stringify(got) === JSON.stringify(before)) return;
        const s = this.outScroll, atEnd = !before || s.offset().y + s.viewport_size().height >= s.content_size().height - 4;
        this.out[addr] = got;
        if (drawer && atEnd && got.lines.length) s.scroll_to_item(got.lines.length - 1);
        cx.notify();
      } catch (e) {
        this.out[addr] = { lines: this.out[addr]?.lines ?? [], error: String(e) };
        cx.notify();
      } finally { this.reading = false; }
    });
  }

  // One line per card: what each terminal in the tree shows last (at most 30, one at a time).
  readLast(model, cx) {
    if (this.readingLast || !model?.lead) return;
    this.readingLast = true;
    const list = [...model.nodes.values()].filter((n) => !n.sub).map((n) => n.address).slice(0, 30);
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        for (const a of list) {
          const r = await hc(["read", a]).catch(() => null);
          if (r?.code !== 0) continue;
          const l = M.lastLine(r.stdout);
          if (l !== this.last[a]) { this.last[a] = l; changed = true; }
        }
      } finally { this.readingLast = false; }
      if (changed) cx.notify();
    });
  }

  // ---- Acting ------------------------------------------------------------------------------------------------------
  // Clicking an agent chooses who you write to; clicking another terminal only shows its output in the drawer.
  choose(n, cx) {
    if (!n) return;
    this.sel = n.address;
    if (n.agent) { this.to = n.address; this.peek = null; } else this.peek = n.address;
    this.read(this.shown(), cx, true);
    cx.notify();
  }
  setLead(addr, cx) {
    this.leadPick = addr; save("lead", addr);
    this.picking = false; this.leadSeen = undefined;
    cx.notify();
  }
  setView(v, cx) { this.view = v; save("view", v); cx.notify(); }

  typed(cx) {
    // "@name " chooses as soon as the name is complete.
    const { to } = M.parseAt(this.msg.value(), this.model?.agents ?? []);
    if (to && /\s/.test(this.msg.value())) { if (to !== this.to) { this.to = to; this.peek = null; } }
    cx.notify();
  }

  send(cx) {
    const list = this.model?.agents ?? [];
    const raw = this.msg.value();
    // Enter on a bare "@part": choose the first agent it matches.
    const hint = M.suggest(raw, list);
    if (hint.length) { this.to = hint[0].address; this.peek = null; this.msg.set_value(""); cx.notify(); return; }
    const p = M.parseAt(raw, list);
    const to = p.to ?? this.to, text = p.text.trim();
    if (p.to) { this.to = p.to; this.peek = null; }
    if (!text) { if (p.to) this.msg.set_value(""); cx.notify(); return; }
    if (!to || this.sending) return;
    const name = this.model?.nodes.get(to)?.name ?? to;
    this.sending = true; this.note = { text: `Sending to ${name}…` }; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["send", to, text]);
        if (r.code === 0) { this.msg.set_value(""); this.note = { text: `Sent to ${name}` }; }
        else this.note = { text: `Couldn't send to ${name}: ${(r.stderr || r.stdout || "").trim()}`, error: true };
      } catch (e) {
        this.note = { text: `Couldn't send to ${name}: ${e}`, error: true };
      } finally {
        this.sending = false;
        cx.notify();
        cx.timer.after(800, (cx) => this.read(to, cx, true));
      }
    });
  }

  // j/k move, h/l fold (h on an open-less row goes to its parent), Enter chooses, / writes, t/m pick the view.
  key(e, cx) {
    const k = e.key, m = e.modifiers ?? {};
    if (m.platform || m.control || m.alt) return;
    if (!this.handle.is_focused()) {
      if (k === "escape") { this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      return;
    }
    const rows = this.rows ?? [], i = rows.findIndex((r) => r.node.address === this.sel);
    const row = rows[i]?.node;
    const go = (j) => { const r = rows[Math.max(0, Math.min(rows.length - 1, j))]; if (r) { this.sel = r.node.address; this.treeScroll.scroll_to_item(rows.indexOf(r)); } };
    if (k === "j" || k === "down") go(i < 0 ? 0 : i + 1);
    else if (k === "k" || k === "up") go(i < 0 ? 0 : i - 1);
    else if ((k === "h" || k === "left") && row) {
      if (row.children.length && !this.folded.has(row.address)) this.fold(row.address, true);
      else if (row.parent) go(rows.findIndex((r) => r.node.address === row.parent));
    } else if ((k === "l" || k === "right") && row) this.fold(row.address, false);
    else if ((k === "enter" || k === "space") && row) this.choose(row, cx);
    else if (k === "/" || k === "i") this.msg.focus();
    else if (k === "t") this.setView("tree", cx);
    else if (k === "m") this.setView("map", cx);
    else if (k === "f") this.cam = null;
    else if (k === "escape" && this.picking) this.picking = false;
    else return;
    cx.stop_propagation();
    cx.notify();
  }
  fold(addr, on) { on ? this.folded.add(addr) : this.folded.delete(addr); save("folded", [...this.folded]); }

  // Dragging the Map's background pans it; event positions are window px, the camera is in layout px.
  movePan(e, cx) {
    const p = this.pan;
    if (!p) return;
    if (e.pressed_button !== "left") { this.pan = null; cx.notify(); return; }
    this.cam = { x: p.cx + (e.position.x - p.x) / p.z, y: p.cy + (e.position.y - p.y) / p.z };
    cx.notify();
  }

  // ---- Drawing -----------------------------------------------------------------------------------------------------
  colors(t) {
    return { working: t.working, needs: t.blocked, done: t.done, idle: t.idle ?? t.dim, running: t.ansi4 ?? t.accent, exited: t.dim, finished: t.dim, stopped: t.dim };
  }

  glyph(t, n, size = 12) {
    const c = this.colors(t)[n.status];
    if (n.status === "working") return svg(`${ICON}/spinner.svg`).size(size).flex_none().text_color(c).spin(900);
    const ch = n.agent || n.sub ? { needs: "◐", done: "✓", idle: "○", exited: "×", finished: "✓", stopped: "×" }[n.status] ?? "●" : n.kind === "shell" ? "$" : "▸";
    return div().w(size + 2).flex_none().flex().justify_center().text_size(size).font_family(this.mono).text_color(c).child(ch);
  }

  pill(t, status) {
    const c = this.colors(t)[status];
    return div().flex_none().h(18).px(7).flex().items_center().rounded(9).border_1().border_color(c).text_color(c)
      .text_size(10.5).font_semibold().child(M.WORD[status] ?? status);
  }

  counts(t, model) {
    const c = model.counts ?? {}, col = this.colors(t);
    const bits = [["needs", "◐", "need you", "needs you"], ["working", "●", "working", "working"], ["done", "✓", "done", "done"]]
      .filter(([s]) => c[s]).map(([s, g, many, one]) => div().flex_none().text_size(11.5).text_color(col[s]).child(`${g} ${c[s]} ${c[s] === 1 ? one : many}`));
    return h_flex().gap(10).items_center().children(bits);
  }

  render(cx) {
    const t = theme();
    if (props()?.strip) return this.strip(t);
    this.mono = settings().font_family ?? "JetBrains Mono";
    const model = this.model = this.build();
    this.rows = M.flatten(model, this.folded);
    if (!this.rows.some((r) => r.node.address === this.sel)) this.sel = this.rows[0]?.node.address ?? null;
    return v_flex().id("orch").size_full().min_h(0).relative().bg(t.canvas).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).key_context("KsOrch")
      .on_action("ks-orch-view", (_e, cx) => this.setView(this.view === "map" ? "tree" : "map", cx))
      .on_key_down((e, cx) => this.key(e, cx))
      .on_mouse_down("left", () => this.handle.focus())
      .child(this.header(t, model))
      .child(!model.lead ? this.empty(t)
        : this.view === "map" ? this.mapBody(t, model) : this.treeBody(t, model))
      .when(Boolean(model.lead), (el) => el.child(this.composer(t, model)))
      .when(this.picking, (el) => el.child(this.leadMenu(t, model)));
  }

  // The strip above the view in the ks-orch layout: the window drags by it; the traffic lights sit on it.
  strip(t) {
    return h_flex().size_full().bg(t.chrome).border_b(1).border_color(t.border).items_center().justify_center()
      .text_size(11.5).font_medium().text_color(t.dim).child("Orchestrator");
  }

  empty(t) {
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(6).p(24)
      .child(div().text_size(14).font_semibold().child("No agent to lead yet"))
      .child(div().max_w(420).text_size(12.5).text_color(t.muted).text_center()
        .child("Start an agent (Claude Code, Codex, …) in a tab. The focused tab's agent becomes the lead, with everything it starts under it."));
  }

  header(t, model) {
    const lead = model.lead;
    const seg = (id, label) => div().id(`v-${id}`).h(24).px(10).flex().items_center().text_size(11.5).font_medium().cursor_pointer()
      .bg(this.view === id ? alpha(t.accent, "24") : t.chrome).text_color(this.view === id ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.setView(id, cx)).child(label);
    const button = (id, label, tip, fn) => div().id(id).h(24).px(9).flex().items_center().rounded(6).border_1().border_color(t.border)
      .bg(t.surface).text_size(11.5).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_click((_e, cx) => { fn(); cx.notify(); }).child(label);
    return h_flex().flex_none().h(42).px(12).gap(10).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.dim).child("LEAD"))
      .child(h_flex().id("lead-pick").flex_none().max_w(320).h(28).px(8).gap(7).items_center().rounded(7).cursor_pointer()
        .border_1().border_color(this.picking ? t.accent : t.border).bg(t.surface).hover((s) => s.bg(t.hover))
        .tooltip("Choose the lead")
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => { this.picking = !this.picking; cx.notify(); })
        .when(Boolean(lead), (el) => el.child(this.glyph(t, lead)).child(div().min_w(0).truncate().font_semibold().child(lead.name))
          .child(div().flex_none().font_family(this.mono).text_size(10.5).text_color(t.dim).child(lead.address)))
        .when(!lead, (el) => el.child(div().text_color(t.muted).child("No agent")))
        .child(svg(`${ICON}/chevron-down.svg`).size(12).flex_none().text_color(t.dim)))
      .when(this.leadPick != null, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("pinned")))
      .when(Boolean(lead), (el) => el.child(this.counts(t, model)))
      .child(div().flex_1())
      .when(this.view === "map" && Boolean(lead), (el) => el
        .child(button("size", this.compact ? "Compact" : "Normal", "Card size", () => { this.compact = !this.compact; save("compact", this.compact); this.cam = null; }))
        .child(button("fit", "Fit", "Back to the whole tree (f)", () => { this.cam = null; })))
      .child(h_flex().flex_none().rounded(7).border_1().border_color(t.border).overflow_hidden()
        .child(seg("tree", "Tree")).child(div().w(1).h(24).bg(t.border)).child(seg("map", "Map")));
  }

  // The lead picker: follow the focused tab, or pin one agent (kept in localStorage).
  leadMenu(t, model) {
    const all = agents();
    const item = (id, on, kids) => h_flex().id(id).h(30).px(8).gap(8).items_center().rounded(6).cursor_pointer()
      .when(on, (el) => el.bg(alpha(t.accent, "1f"))).hover((s) => s.bg(t.hover)).children(kids);
    return v_flex().id("lead-menu").absolute().top(40).left(46).w(360).max_h(360).p(4).gap(1).rounded(8)
      .border_1().border_color(t.border).bg(t.popover).shadow_lg().overflow_y_scrollbar()
      .on_mouse_down_out((_e, cx) => { this.picking = false; cx.notify(); })
      .on_mouse_down("left", stop)
      .child(item("lead-follow", this.leadPick == null, [
        div().w(14).flex_none().text_color(t.accent).child(this.leadPick == null ? "✓" : ""),
        div().flex_1().child("Follow the focused tab"),
      ]).on_click((_e, cx) => this.setLead(null, cx)))
      .child(div().h(1).mx(6).my(3).bg(t.border))
      .when(!all.length, (el) => el.child(div().px(10).py(6).text_size(12).text_color(t.dim).child("No agents running")))
      .children(all.map((a) => {
        const n = { status: M.statusOf({ state: "live" }, a.status, true), agent: true };
        return item(`lead-${a.address}`, this.leadPick === a.address, [
          div().w(14).flex_none().text_color(t.accent).child(this.leadPick === a.address ? "✓" : ""),
          this.glyph(t, n),
          div().flex_1().min_w(0).truncate().child(M.nameOf(null, null, a)),
          div().flex_none().max_w(120).truncate().text_size(11).text_color(t.dim).child(`${a.space_name ?? ""} · ${a.tab_name ?? ""}`),
          div().flex_none().font_family(this.mono).text_size(10.5).text_color(t.dim).child(a.address),
        ]).on_click((_e, cx) => this.setLead(a.address, cx));
      }));
  }

  // ---- Tree view ---------------------------------------------------------------------------------------------------
  treeBody(t, model) {
    return v_flex().flex_1().min_h(0).p(8).gap(8)
      .child(this.drawer(t, model).flex_1())
      .child(v_flex().flex_1().min_h(0).rounded(9).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
        .child(h_flex().flex_none().h(32).px(10).gap(8).items_center().border_b(1).border_color(t.border)
          .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(`UNDER ${model.lead.name.toUpperCase()}`))
          .child(div().flex_1())
          .child(div().text_size(11).text_color(t.dim).child(`${model.nodes.size - 1} under it`)))
        .child(v_flex().id("tree-list").flex_1().min_h(0).p(6).overflow_y_scrollbar().track_scroll(this.treeScroll)
          .children(this.rows.flatMap((r) => this.treeRow(t, r))))
        .child(div().flex_none().px(10).py(5).border_t(1).border_color(t.border).font_family(this.mono).text_size(10.5).text_color(t.dim)
          .child("j/k move · h/l fold · Enter choose · / write · Tab map")));
  }

  treeRow(t, r) {
    const n = r.node, col = this.colors(t);
    const sel = n.address === this.sel, to = n.address === this.to, shown = n.address === this.shown();
    const kids = n.children.length > 0, open = !this.folded.has(n.address);
    const guide = (g, i) => div().id(`g-${n.address}-${i}`).w(16).h(32).flex_none().relative()
      .when(g === "line" || g === "tee", (el) => el.child(div().absolute().left(7).top(0).w(1).h(32).bg(t.input ?? t.border)))
      .when(g === "elbow", (el) => el.child(div().absolute().left(7).top(0).w(1).h(16).bg(t.input ?? t.border)))
      .when(g === "tee" || g === "elbow", (el) => el.child(div().absolute().left(7).top(16).w(8).h(1).bg(t.input ?? t.border)));
    const sub = [n.address, n.agent ? null : n.program, n.where, this.last[n.address]].filter(Boolean).join(" · ");
    const folded = kids && !open ? M.worst(n) : null;
    const row = h_flex().id(`row-${n.address}`).h(32).flex_none().pr(6).pl(4).gap(6).items_center().rounded(6).cursor_pointer()
      .when(n.status === "needs" && !sel, (el) => el.bg(alpha(col.needs, "1c")))
      .when(sel, (el) => el.bg(alpha(t.accent, "1f")).border_1().border_color(t.accent))
      .when(!sel, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { this.handle.focus(); this.choose(n, cx); })
      .when(to, (el) => el.child(div().w(3).h(20).flex_none().rounded(2).bg(t.accent)))
      .when(!to, (el) => el.child(div().w(3).flex_none()))
      .children(r.guides.map(guide))
      .child(div().id(`fold-${n.address}`).w(14).flex_none().flex().justify_center()
        .when(kids, (el) => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); this.fold(n.address, open); cx.notify(); })
          .child(svg(`${ICON}/chevron-${open ? "down" : "right"}.svg`).size(11).text_color(folded ? col[folded] : t.dim))))
      .child(this.glyph(t, n))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.5).when(n === this.model.lead, (el) => el.font_semibold()).child(n.name))
        .child(div().truncate().font_family(this.mono).text_size(10.5).text_color(t.dim).child(sub)))
      .when(shown && !to, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("shown")))
      .when(!kids || open, (el) => el.child(this.pill(t, n.status)))
      .when(Boolean(folded), (el) => el.child(div().flex_none().text_size(10.5).text_color(col[folded]).child(`${n.children.length} folded`)));
    return r.heading
      ? [div().flex_none().px(8).pt(8).pb(3).text_size(10.5).font_semibold().text_color(t.dim).child(r.heading.toUpperCase()), row]
      : [row];
  }

  // ---- Map view ----------------------------------------------------------------------------------------------------
  mapBody(t, model) {
    const w = this.size?.width ?? 1000;
    const drawerW = Math.round(Math.max(260, Math.min(520, w * 0.36)));
    return h_flex().id("map-body").flex_1().min_h(0).p(8).gap(8).items_start()
      .on_size_change((s, cx) => { const first = !this.size; this.size = { width: s.width / (settings().zoom || 1) }; if (first) cx.notify(); })
      .child(this.map(t, model))
      .child(this.drawer(t, model).w(drawerW).h_full().flex_none());
  }

  map(t, model) {
    const C = CARD[this.compact ? "compact" : "normal"];
    const L = M.layoutMap(model, C);
    const view = this.mapSize;
    if (!this.cam && view) this.cam = { x: Math.max(16, (view.width - L.width) / 2), y: Math.max(16, Math.min(40, (view.height - L.height) / 2)) };
    const cam = this.cam ?? { x: 16, y: 16 };
    const col = this.colors(t);
    const line = t.input ?? t.border;
    const seg = (key, x, y, w, h, c) => div().id(key).absolute().left(x).top(y).w(w).h(h).bg(c);
    const edges = L.links.flatMap(({ from, to }) => {
      const px = from.x + C.w / 2, py = from.y + C.h, mid = py + C.gy / 2;
      const xs = to.map((k) => k.x + C.w / 2), x0 = Math.min(px, ...xs), x1 = Math.max(px, ...xs);
      return [
        seg(`e-${from.node.address}-v`, px - 0.75, py, 1.5, C.gy / 2, line),
        seg(`e-${from.node.address}-h`, x0 - 0.75, mid - 0.75, x1 - x0 + 1.5, 1.5, line),
        ...to.map((k) => {
          const hot = k.node.address === this.to, ask = k.node.status === "needs";
          return seg(`e-${k.node.address}`, k.x + C.w / 2 - (hot ? 1 : 0.75), mid, hot ? 2 : 1.5, C.gy / 2, hot ? t.accent : ask ? col.needs : line);
        }),
      ];
    });
    const needs = [...model.nodes.values()].filter((n) => n.status === "needs").length;
    return div().id("map").relative().flex_1().h_full().min_w(0).overflow_hidden().rounded(9).border_1().border_color(t.border).bg(t.background)
      .when(Boolean(this.pan), (el) => el.cursor_grabbing()).when(!this.pan, (el) => el.cursor_grab())
      .on_size_change((s, cx) => { const z = settings().zoom || 1, first = !this.mapSize; this.mapSize = { width: s.width / z, height: s.height / z }; if (first) cx.notify(); })
      .on_mouse_down("left", (e, cx) => { this.handle.focus(); this.pan = { x: e.position.x, y: e.position.y, cx: cam.x, cy: cam.y, z: settings().zoom || 1 }; cx.notify(); })
      .on_window_mouse_move((e, cx) => this.movePan(e, cx))
      .on_window_mouse_up("left", (_e, cx) => { if (this.pan) { this.pan = null; cx.notify(); } })
      .on_scroll_wheel((e, cx) => { const z = settings().zoom || 1; this.cam = { x: cam.x + e.delta.x / z, y: cam.y + e.delta.y / z }; cx.notify(); })
      .child(div().id("world").absolute().left(cam.x).top(cam.y).w(L.width).h(L.height)
        .children(edges)
        .children(L.cards.map((c) => this.card(t, model, c, C))))
      .when(needs > 0, (el) => el.child(div().absolute().left(10).top(10).px(9).h(24).flex().items_center().rounded(7)
        .border_1().border_color(col.needs).bg(t.surface).text_size(12).font_medium().text_color(col.needs)
        .child(`◐ ${needs} ${needs === 1 ? "needs" : "need"} you`)))
      .child(div().absolute().left(10).bottom(10).px(8).h(22).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.surface)
        .text_size(11).text_color(t.dim).child("Drag to move · scroll to pan · f fits"));
  }

  card(t, model, c, C) {
    const n = c.node, col = this.colors(t);
    const lead = n === model.lead, to = n.address === this.to, needs = n.status === "needs", sel = n.address === this.sel;
    const last = this.last[n.address];
    const border = to ? t.accent : needs ? col.needs : sel ? t.muted : t.border;
    return v_flex().id(`card-${n.address}`).absolute().left(c.x).top(c.y).w(C.w).h(C.h).px(10).py(8).gap(5).overflow_hidden()
      .rounded(10).border(to || lead ? 2 : 1).border_color(border).cursor_pointer()
      .when(n.own, (el) => el.border_dashed())
      .bg(to ? alpha(t.accent, "14") : needs ? alpha(col.needs, "14") : t.surface)
      .when(to || needs, (el) => el.shadow_md())
      .hover((s) => s.border_color(to ? t.accent : t.muted))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { this.handle.focus(); this.choose(n, cx); })
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(this.glyph(t, n))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).child(lead ? `Lead · ${n.name}` : n.name))
        .child(div().flex_none().font_family(this.mono).text_size(10.5).text_color(t.dim).child(n.address)))
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(this.pill(t, n.status))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child([n.agent ? null : n.program, n.where].filter(Boolean).join(" · "))))
      .when(!this.compact, (el) => el.child(div().min_w(0).truncate().pl(7).border_l(2).border_color(needs ? col.needs : t.border)
        .font_family(this.mono).text_size(11).text_color(last ? t.muted : t.dim).child(last || (n.status === "exited" ? "exited" : "…"))));
  }

  // ---- Drawer ------------------------------------------------------------------------------------------------------
  drawer(t, model) {
    const addr = this.shown(), n = model.nodes.get(addr), out = this.out[addr];
    const writing = addr === this.to;
    return v_flex().id("drawer").min_h(0).rounded(9).border_1().border_color(writing ? t.border : t.accent).bg(t.background).overflow_hidden()
      .child(h_flex().flex_none().h(30).px(10).gap(8).items_center().bg(t.surface).border_b(1).border_color(t.border)
        .when(Boolean(n), (el) => el.child(this.glyph(t, n)).child(div().flex_none().max_w(260).truncate().font_semibold().text_size(12).child(n.name)))
        .child(div().flex_none().font_family(this.mono).text_size(10.5).text_color(t.dim).child(addr ?? ""))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted)
          .child(writing ? "live · what you write goes here" : "live · shown only; you write to the chosen agent"))
        .when(!writing, (el) => el.child(div().id("drawer-back").flex_none().h(20).px(7).flex().items_center().rounded(5).border_1().border_color(t.accent)
          .text_size(11).text_color(t.accent).cursor_pointer().on_mouse_down("left", stop)
          .on_click((_e, cx) => { this.peek = null; cx.notify(); }).child("Back"))))
      .child(v_flex().id("out").flex_1().min_h(0).px(12).py(8).overflow_y_scrollbar().track_scroll(this.outScroll)
        .font_family(this.mono).text_size(11.5).text_color(t.foreground)
        .when(!out, (el) => el.child(div().text_color(t.dim).child(checking() ? "" : "Reading…")))
        .when(Boolean(out?.error), (el) => el.child(div().text_color(t.blocked).child(`Couldn't read ${addr}: ${out.error}`)))
        .children((out?.lines ?? []).map((l) => div().min_h(16).child(l || " "))));
  }

  // ---- Composer ----------------------------------------------------------------------------------------------------
  composer(t, model) {
    const list = model.agents, to = model.nodes.get(this.to);
    const hint = M.suggest(this.msg.value(), list);
    const chip = (n) => {
      const on = n.address === this.to;
      return h_flex().id(`to-${n.address}`).flex_none().h(24).pl(7).pr(9).gap(6).items_center().rounded(12).cursor_pointer()
        .border_1().border_color(on ? t.accent : t.border).bg(on ? alpha(t.accent, "1f") : t.chrome)
        .text_size(11.5).font_medium().text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.choose(n, cx))
        .child(this.glyph(t, n, 11))
        .child(div().max_w(160).truncate().child(n === model.lead ? `Lead · ${n.name}` : n.name))
        .child(div().font_family(this.mono).text_size(10).text_color(t.dim).child(`@${n.handle}`));
    };
    return v_flex().id("composer").flex_none().mx(8).mb(8).p(8).gap(6).rounded(9).border_1().border_color(t.accent).bg(t.surface)
      .on_mouse_down("left", stop)
      .child(h_flex().id("to-row").gap(6).items_center().overflow_x_scrollbar()
        .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.dim).child("TO"))
        .children(list.map(chip)))
      .when(hint.length > 0, (el) => el.child(h_flex().gap(6).items_center()
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Enter picks"))
        .children(hint.slice(0, 6).map(chip))))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().max_w(220).truncate().text_size(12).font_semibold().text_color(t.accent).child(`→ ${to?.name ?? "nobody"}`))
        .child(div().flex_1().min_w(0).h(32).px(8).flex().items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.msg).w_full().text_size(13).text_color(t.foreground)))
        .child(h_flex().id("send").flex_none().h(30).px(10).gap(6).items_center().rounded(7).border_1().border_color(t.accent)
          .text_size(12).font_medium().text_color(t.accent).cursor_pointer().hover((s) => s.bg(alpha(t.accent, "1f")))
          .when(this.sending, (el) => el.opacity(0.5))
          .on_click((_e, cx) => this.send(cx))
          .child("Send").child(div().font_family(this.mono).text_size(10).text_color(t.dim).child("Enter"))))
      .when(Boolean(this.note), (el) => el.child(div().text_size(11).text_color(this.note.error ? t.blocked : t.dim).child(this.note.text)));
  }
}
