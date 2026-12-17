// Asks before something destructive, e.g. "Close tab?". Opened as a window (kind "window", key "ks-confirm") with
// props { title, detail, command: { name, args } }: a mod opened as a dialog didn't get the keyboard.
// Cloned from Herdr's `confirm`: Cancel is chosen when it opens, so Enter
// cancels; Tab and Shift-Tab (or ←/→, h/l) move between Cancel and Confirm, Enter or Space
// presses the chosen one, Esc cancels.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, theme, shared, setShared } from "herdr";
import * as closing from "./lib/closing.js";

export default class Confirm extends View {
  init(_props, cx) {
    // The dialog holds the keyboard itself (the element with on_key_down tracks this handle): keys only reach the
    // element that has the keyboard, and the buttons aren't focusable; `at` is the chosen one, drawn with a ring.
    this.handle = cx.focus_handle();
    this.at = "no";
    this.overlay = props()?.overlay;
    this.handle.focus();
    // Tab never reaches on_key_down: the window takes it to move the keyboard to its next tab stop, out of the
    // dialog. Bound in the dialog's own key context, Tab and Shift-Tab dispatch this dialog's action instead.
    try { cx.bind_keys([{ keystroke: "tab", action: "ks-confirm-other", context: "KsConfirm" }, { keystroke: "shift-tab", action: "ks-confirm-other", context: "KsConfirm" }]); } catch {}
    // Something (the pane the click came from, a key strip closing) takes the keyboard back after this opens, at
    // varying times: while the confirmation is up, it takes it back whenever it lost it.
    cx.timer.every(80, () => {
      if (!this.handle.is_focused()) this.handle.focus();
    });
  }

  // ks-tabs and ks-pane keep the open dialog under this key, so only one is up at a time.
  // A newer dialog may already have replaced the id: leave that one alone.
  async close() {
    if (shared("ks-confirm.open") === this.overlay) setShared("ks-confirm.open", null);
  }

  // Tab and Shift-Tab go to the other button.
  move(cx) {
    this.at = this.at === "no" ? "yes" : "no";
    cx.notify();
  }

  press(which = this.at) {
    const p = props();
    closeOverlay(p.overlay);
    if (which !== "yes") return;
    // ks: tabs and spaces close with 30 s to undo (lib/closing.js).
    if (p.soft?.kind === "space") closing.closeSpace(p.soft.id);
    else if (p.soft?.kind === "tab") closing.closeTab(p.soft.id);
    else run(p.command.name, p.command.args ?? {});
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    const button = (id, label, bg, fg, border) =>
      h_flex().id(id).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).h(32).px(14).items_center().rounded(8).border_1().border_color(border).bg(bg).text_color(fg).cursor_pointer()
        .hover((s) => s.opacity(0.88))
        .on_click(() => { this.at = id; this.press(id); })
        .child(label)
        .when(this.at === id, (el) => el.relative().child(div().absolute().inset(-3).rounded(10).border(2).border_color(t.accent)));
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .key_context("KsConfirm")
      .on_action("ks-confirm-other", (_e, cx) => this.move(cx))
      .on_key_down((e, cx) => {
        if (e.key === "tab") this.move(cx);
        else if (e.key === "enter" || e.key === "space") this.press();
        else if (e.key === "left" || e.key === "right" || e.key === "h" || e.key === "l") { this.at = e.key === "left" || e.key === "h" ? "no" : "yes"; cx.notify(); }
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(p.title ?? "Are you sure?")).child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().text_color(t.muted).child(p.detail ?? ""))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .text_size(12)
          .child(button("no", "Cancel", t.raised, t.foreground, t.input))
          .child(button("yes", "Confirm", t.solid, t.solid_foreground, t.solid)),
      );
  }
}
