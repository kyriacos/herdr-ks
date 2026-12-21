// ks-orch's data, as plain functions of what Herdr reports (agents(), terminals(), panes(), focused()). Nothing here
// imports "herdr", so node can load and test it without the app.
//
// The lead is one agent; its tree is every live terminal whose `parent` chain leads to it (agents and shells it started
// with `hc run`), plus the other terminals in the lead's own tab (a dev server split beside it), marked `own`.

// ---- Text --------------------------------------------------------------------------------------------------------
// CSI, OSC (ended by BEL or ST) and two-byte escapes.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export const stripAnsi = (s) => String(s ?? "").replace(ANSI, "").replace(/\r/g, "");

// The last `n` lines of a terminal's text, without escapes or trailing blank lines.
export function tail(text, n = 60) {
  const lines = stripAnsi(text).split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.slice(-n);
}

// Lines that are an agent's frame, not what it said: box and rule lines, an empty prompt, key hints.
const FRAME = /^[\s─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═║╔╗╚╝▔▁▀▄█░▒▓·•\-_=~]*$/;
const PROMPT = /^\s*[│┃]?\s*[❯>›$%#]\s/;
const EMPTY_PROMPT = /^\s*[│┃]?\s*[❯>›$%#]\s*[│┃]?\s*$/;
const HINT = /\? for shortcuts|esc to interrupt|shift\+tab|bypass permissions|accept edits|auto-accept|ctrl\+[a-z] to |press enter|enter to (send|confirm)|tab to /i;

// One line that says what the terminal is doing now: the last line that isn't frame, prompt or hint.
export function lastLine(text) {
  const lines = tail(text, 200);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    // A spinner line ("✻ Running tests… (12s · esc to interrupt)") says what it's doing, hint or not.
    const busy = /^\s*[✻✶✳✢✽]\s+\S/.test(l);
    if (FRAME.test(l) || EMPTY_PROMPT.test(l) || (HINT.test(l) && !busy)) continue;
    // An agent's prompt line (❯, ›, or inside its input box) holds the person's unsent draft, not output; a shell's
    // prompt line is fine.
    if (PROMPT.test(l) && /[❯›│┃]/.test(l)) continue;
    return l.replace(/^[\s│┃]+|[\s│┃]+$/g, "").slice(0, 200);
  }
  return "";
}

// ---- Terminals ---------------------------------------------------------------------------------------------------
// One word for a terminal's state, as cards and rows show it:
// working, needs (blocked or errored: needs you), done, idle; running and exited for terminals that aren't agents.
export function statusOf(t, agentStatus, agent) {
  if (t?.state && t.state !== "live") return "exited";
  const s = agentStatus ?? (typeof t?.status === "string" ? t.status : null);
  if (s === "blocked" || s === "error") return "needs";
  if (s === "working" || s === "done" || s === "idle") return s;
  return agent ? "idle" : "running";
}
export const WORD = { working: "working", needs: "needs you", done: "done", idle: "idle", running: "running", exited: "exited", finished: "finished", stopped: "stopped" };
const RANK = { needs: 5, done: 4, working: 3, idle: 2, running: 1, exited: 0, finished: 0, stopped: 0 };

// A title worth showing: not empty, not a path, not just the program's name.
function telling(title, program) {
  const s = String(title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "").trim();
  if (!s || /^[~/]|^[A-Za-z]:\\/.test(s) || s.includes("@")) return null;
  if (program && (s === program.name || s.toLowerCase() === program.key)) return null;
  return s;
}
const base = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || p || "";

export function nameOf(t, pane, agent) {
  return pane?.name || agent?.pane_name || t?.name || telling(agent?.title ?? t?.title, t?.program ?? agent?.program)
    || t?.template || t?.program?.name || agent?.program?.name || t?.address || agent?.address || "?";
}

// A short handle for @-mentions: the name in lower case, words joined by dashes.
export const slug = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "agent";

// ---- The lead ----------------------------------------------------------------------------------------------------
// The saved choice while it's alive; else the agent of the focused terminal; else the focused tab's agent (its focused
// one first); else the first agent there is. Null without agents.
export function pickLead({ agents = [], terminals = [], focused = null, saved = null }) {
  if (saved && (agents.some((a) => a.address === saved) || terminals.some((t) => t.address === saved && (t.state ?? "live") === "live"))) return saved;
  if (focused?.agent && agents.some((a) => a.address === focused.agent)) return focused.agent;
  if (focused?.terminal && agents.some((a) => a.address === focused.terminal)) return focused.terminal;
  const inTab = agents.filter((a) => a.tab === focused?.tab);
  return (inTab.find((a) => a.focused) ?? inTab[0] ?? agents.find((a) => a.focused) ?? agents[0])?.address ?? null;
}

// ---- The tree ----------------------------------------------------------------------------------------------------
// { lead, nodes: Map(address -> node), agents: [lead + agent nodes, tree order], counts }. A node:
// { address, name, status, agent, kind ("agent" | "shell" | "program"), program, cwd, where, own, depth, parent, children }.
export function buildModel({ lead, agents = [], terminals = [], panes = [], subs = {} }) {
  const nodes = new Map();
  const empty = { lead: null, nodes, agents: [], counts: {}, own: [] };
  if (!lead) return empty;
  const byAgent = new Map(agents.map((a) => [a.address, a]));
  const byPane = new Map(panes.filter((p) => p.terminal).map((p) => [p.terminal, p]));
  const live = terminals.filter((t) => (t.state ?? "live") === "live" || t.address === lead);
  const byAddr = new Map(live.map((t) => [t.address, t]));
  const kids = new Map();
  for (const t of live) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);

  const make = (addr, depth, parent, own) => {
    const t = byAddr.get(addr) ?? { address: addr }, a = byAgent.get(addr), p = byPane.get(addr);
    const program = t.program ?? a?.program ?? null;
    const agent = Boolean(a || program?.agent);
    const n = {
      address: addr, name: nameOf(t, p, a), agent, own,
      kind: agent ? "agent" : program?.shell ? "shell" : "program",
      status: statusOf(t, a?.status, agent), program: program?.name ?? null,
      cwd: p?.cwd ?? t.cwd ?? null, where: base(p?.cwd ?? t.cwd), depth, parent, children: [],
    };
    nodes.set(addr, n);
    for (const k of kids.get(addr) ?? []) if (!nodes.has(k.address)) n.children.push(make(k.address, depth + 1, addr, own));
    for (const s of subs[addr] ?? []) n.children.push(subNode(s, depth + 1, addr, own));
    return n;
  };
  const subNode = (s, depth, parent, own) => {
    const n = {
      address: `${parent}~${s.id}`, name: s.name, agent: false, own, kind: "subagent", sub: s,
      status: s.status, program: s.type, cwd: null, where: "", depth, parent, children: [],
    };
    nodes.set(n.address, n);
    return n;
  };
  const root = make(lead, 0, null, false);
  // The rest of the lead's tab: what runs beside it without being its child.
  const tab = byAgent.get(lead)?.tab ?? byPane.get(lead)?.tab ?? null;
  const own = tab == null ? [] : panes
    .filter((p) => p.tab === tab && p.terminal && !nodes.has(p.terminal) && byAddr.has(p.terminal))
    .map((p) => make(p.terminal, 1, lead, true));

  const all = [...nodes.values()];
  const counts = {};
  for (const n of all) counts[n.status] = (counts[n.status] ?? 0) + 1;
  const list = all.filter((n) => n.agent);
  // Handles for @: unique, the address added where two names agree.
  const seen = {};
  for (const n of list) { n.handle = slug(n.name); seen[n.handle] = (seen[n.handle] ?? 0) + 1; }
  for (const n of list) if (seen[n.handle] > 1) n.handle = `${n.handle}-${slug(n.address)}`;
  return { lead: root, nodes, own, agents: list, counts };
}

// The most urgent status in a subtree (a folded row shows it).
export function worst(n) {
  let s = n.status;
  for (const c of n.children) { const w = worst(c); if (RANK[w] > RANK[s]) s = w; }
  return s;
}

// Rows for the Tree view: the lead, its subtree depth first (folded nodes hide theirs), then its tab's own terminals
// under a heading. `guides` per level: "tee" (├), "elbow" (└), "line" (│) or "" (blank).
export function flatten(model, folded = new Set()) {
  const rows = [];
  if (!model?.lead) return rows;
  rows.push({ node: model.lead, guides: [] });
  const walk = (n, trail) => n.children.forEach((c, i, all) => {
    const last = i === all.length - 1;
    rows.push({ node: c, guides: [...trail, last ? "elbow" : "tee"] });
    if (!folded.has(c.address)) walk(c, [...trail, last ? "" : "line"]);
  });
  if (!folded.has(model.lead.address)) walk(model.lead, []);
  model.own.forEach((c, i, all) => {
    const last = i === all.length - 1;
    rows.push({ node: c, guides: [last ? "elbow" : "tee"], heading: i === 0 ? "In its tab" : null });
    if (!folded.has(c.address)) walk(c, [last ? "" : "line"]);
  });
  return rows;
}

// ---- Subagents --------------------------------------------------------------------------------------------------
// Claude Code runs its subagents (the Agent tool) inside its own process, so they are no terminals. It writes them to
// ~/.claude/projects/<folder>/<session>/subagents/agent-<id>.meta.json and .jsonl; the session comes from
// ~/.claude/sessions/<pid>.json. The folder is the session's cwd with every other character than letters and digits
// made a dash.
export const projectDir = (cwd) => String(cwd ?? "").replace(/[^A-Za-z0-9]/g, "-");

// A subagent still writing within this long counts as working; one that isn't finished and has gone quiet, stopped.
export const QUIET_MS = 120000;

// The scan prints one line per subagent, newest first: "<mtime s>\t<id>\t<meta json>".
// [{ id, name, type, status ("working" | "finished" | "stopped"), mtime (ms), file (its .jsonl) }].
export function parseSubs(text, dir, now = Date.now()) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const [mt, id, json] = line.split("\t");
    if (!id || !json) continue;
    let m;
    try { m = JSON.parse(json); } catch { continue; }
    const mtime = Number(mt) * 1000;
    const status = m.finished ? "finished" : now - mtime < QUIET_MS ? "working" : "stopped";
    out.push({ id, name: m.description || m.agentType || id, type: m.agentType ?? null, status, mtime, file: `${dir}/${id}.jsonl` });
  }
  return out;
}

const clip = (s, n = 160) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// What a tool call was about, in a few words: the first telling field of its input.
function toolGist(input) {
  if (!input || typeof input !== "object") return "";
  for (const k of ["description", "command", "file_path", "pattern", "query", "url", "prompt"]) if (input[k]) return clip(input[k], 100);
  return "";
}

// A subagent's transcript (JSON lines, maybe cut at the front) as lines to read: what it said, the tools it ran
// ("→ Bash: npm test"), and what it was asked ("› …").
export function transcriptLines(text, n = 60) {
  const lines = [];
  for (const raw of String(text ?? "").split("\n")) {
    let d;
    try { d = JSON.parse(raw); } catch { continue; }
    const m = d?.message, c = m?.content;
    if (typeof c === "string") { if (m.role === "user") lines.push(`› ${clip(c)}`); continue; }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "text" && b.text?.trim()) {
        const pre = m.role === "user" ? "› " : "";
        for (const l of b.text.split("\n").map((x) => x.trimEnd()).filter(Boolean).slice(0, 12)) lines.push(pre + clip(l, 200));
      } else if (b?.type === "tool_use") lines.push(`→ ${b.name}${toolGist(b.input) ? `: ${toolGist(b.input)}` : ""}`);
    }
  }
  return lines.slice(-n);
}

// ---- The map -----------------------------------------------------------------------------------------------------
// A tidy tree: each subtree as wide as its children together, a parent centred over them; the lead's own terminals
// follow its children. Cards are w × h; gx between neighbours, gy between generations.
// { cards: [{ node, x, y }], links: [{ from: {x, y}, to: [{ node, x, y }] }] (card top-left corners), width, height }.
export function layoutMap(model, { w = 220, h = 92, gx = 28, gy = 56 } = {}) {
  const out = { cards: [], links: [], width: 0, height: 0 };
  if (!model?.lead) return out;
  const under = (n) => (n === model.lead ? [...n.children, ...model.own] : n.children);
  const width = new Map();
  const measure = (n) => {
    const k = under(n);
    const sum = k.reduce((s, c) => s + measure(c), 0) + gx * Math.max(0, k.length - 1);
    width.set(n, Math.max(w, sum));
    return width.get(n);
  };
  const place = (n, x, depth) => {
    const at = { node: n, x: x + (width.get(n) - w) / 2, y: depth * (h + gy) };
    out.cards.push(at);
    out.height = Math.max(out.height, at.y + h);
    const k = under(n);
    if (!k.length) return at;
    const total = k.reduce((s, c) => s + width.get(c), 0) + gx * (k.length - 1);
    let cx = x + (width.get(n) - total) / 2;
    const to = [];
    for (const c of k) { to.push(place(c, cx, depth + 1)); cx += width.get(c) + gx; }
    out.links.push({ from: at, to });
    return at;
  };
  out.width = measure(model.lead);
  place(model.lead, 0, 0);
  return out;
}

// ---- The composer ------------------------------------------------------------------------------------------------
// `@name rest` at the start of a message: the agent it names (by handle or address) and the rest. `to` is null when
// nothing at the start names one; then the text is left as it was.
export function parseAt(text, agents = []) {
  const m = /^@(\S+)(?:\s+|$)/.exec(String(text ?? ""));
  if (!m) return { to: null, text: String(text ?? "") };
  const want = m[1].toLowerCase();
  const hit = agents.find((n) => n.handle === want || n.address.toLowerCase() === want);
  return hit ? { to: hit.address, text: String(text).slice(m[0].length) } : { to: null, text: String(text) };
}

// While the message is just "@part": the agents whose handle, name or address starts with it.
export function suggest(text, agents = []) {
  const m = /^@(\S*)$/.exec(String(text ?? ""));
  if (!m) return [];
  const q = m[1].toLowerCase();
  return agents.filter((n) => n.handle.startsWith(q) || n.name.toLowerCase().startsWith(q) || n.address.toLowerCase().startsWith(q));
}
