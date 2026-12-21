// ks-back: go back to where you were, like a browser's back button. It remembers the spaces, tabs and
// panes you visit (history.js); ks-back.back (⌃-) shows the one before, ks-back.forward (⌃⇧-) undoes it.
// It lives as a floating block that draws nothing, so it runs whenever the ks layout is shown.
import { View, div } from "gpui-kit";
import { focused, spaces, nextCommand, run, checking } from "herdr";
import * as H from "./history.js";

const placeNow = () => {
  const f = focused();
  return f?.tab ? { space: f.space, tab: f.tab, pane: f.pane ?? null } : null;
};

// A place still exists while its tab does (a closed pane falls back to the tab).
const alive = (p) => spaces().some((s) => s.id === p.space && s.tabs.some((t) => t.id === p.tab));

export default class Back extends View {
  init(initial, cx) {
    this.h = H.start();
    if (checking()) return;
    this.watch();
    cx.timer.every(250, () => this.watch());
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "back") this.go(-1, cx);
        else if (c === "forward") this.go(1, cx);
      }
    });
  }

  watch() { this.h = H.moved(this.h, placeNow(), Date.now()); }

  go(dir, cx) {
    this.watch();
    const { h, place } = H.jump(this.h, dir, alive, Date.now());
    this.h = h;
    if (!place) return;
    // Layout commands run once the current render is done.
    cx.spawn(async () => {
      if (!spaces().find((s) => s.id === place.space)?.active) run("space.select", { id: place.space });
      run("tab.select", { id: place.tab });
      if (place.pane) run("pane.focus", { pane: place.pane });
    });
  }

  render() { return div(); }
}
