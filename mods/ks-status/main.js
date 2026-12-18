// Cloned from Herdr's `workspace-status` mod for ks: focus mode dims it (lib/focus.js), and it carries ks-chat's
// switch (how many messages wait in the queue of the focused agent) and tells ks-chat how wide the work area is.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, theme, run, window, keys, shared, setShared, focused } from "herdr";
import { dimmed } from "./lib/focus.js";

export default class WorkspaceStatus extends View {
  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint(t) {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  // ks: focus mode dims this until hovered (lib/focus.js).
  render(cx) { return dimmed(this, this.renderInner(cx)); }

  renderInner() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    // ks-chat: the focused agent's queue (else every queue), and a click opens or closes the panel.
    const chat = shared("ks-chat")?.agents ?? {}, chatOpen = shared("ks-chat.open") === true;
    const mine = chat[focused()?.terminal ?? ""]?.queue?.length;
    const queued = mine ?? Object.values(chat).reduce((n, a) => n + (a?.queue?.length ?? 0), 0);
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex().id("ks-status").size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      // ks-chat floats over the terminals and sizes itself from this: the work area's width, in window px.
      .on_size_change((size, _cx) => { if (Math.abs((shared("ks-chat.work") ?? 0) - size.width) > 1) setShared("ks-chat.work", size.width); })
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} agents`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`))))
      .child(div().flex_1())
      .child(h_flex().id("chat").gap(6).items_center().cursor_pointer().text_color(chatOpen ? t.accent : t.muted).hover(s => s.text_color(t.foreground))
        .tooltip("Chat with the agent: history, queue, presets (⌘⇧I)")
        .on_click(() => setShared("ks-chat.open", !chatOpen))
        .child("Chat").when(queued > 0, el => el.child(div().text_color(t.accent).child(`${queued} queued`))).child(div().text_color(t.dim).child("⌘⇧I")))
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}
