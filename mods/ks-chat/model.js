// ks-chat's data and rules, with no Herdr calls, so node can test them (node mods/ks-chat/model.test.js).
//
// Everything is per agent (its terminal address): its queue, its history and whether its
// queue sends by itself. Presets are shared by every agent.

export const HISTORY_MAX = 200; // the default; the setting "chatHistoryMax" can change it
// After a queued message goes out, the next waits for the agent to work and go idle again. An agent that never
// shows it worked (a message it took in silence) frees the queue after this long.
export const QUIET_MS = 20000;
// A message stopped on a placeholder with no value is tried again after this long (a PR opened meanwhile, say).
export const RETRY_MS = 30000;

import { PLACEHOLDERS } from "./lib/chatpresets.js";
export { DEFAULT_PRESETS, PLACEHOLDERS, presetsOf, togglePin, addPreset, updatePreset, removePreset, movePreset } from "./lib/chatpresets.js";

const PH = /\{([a-z]+)\}/g;
export const hasPlaceholders = (text) => /\{[a-z]+\}/.test(String(text ?? ""));
// The placeholders a text uses that are known names.
export const usedPlaceholders = (text) => [...new Set([...String(text ?? "").matchAll(PH)].map((m) => m[1]))].filter((k) => PLACEHOLDERS.some((p) => p.key === k));

// Fills the known placeholders from `vars`. { text, missing: [names with no value] }. Unknown names stay as written.
export function fill(text, vars) {
  const missing = [];
  const out = String(text ?? "").replace(PH, (m, k) => {
    if (!PLACEHOLDERS.some((p) => p.key === k)) return m;
    const v = vars?.[k];
    if (v == null || v === "") { missing.push(k); return m; }
    return String(v);
  });
  return { text: out, missing: [...new Set(missing)] };
}

// An issue id in a branch name: "sam/web-42-search-filters" -> "WEB-42".
export function ticketOf(branch) {
  const m = String(branch ?? "").match(/(?:^|[/_-])([a-z][a-z0-9]{1,9}-\d+)(?=$|[/_-])/i);
  return m ? m[1].toUpperCase() : null;
}

export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// `auto`: whether an agent new to the panel sends its queue by itself (the setting "chatAutoSend").
export function emptyAgent(auto = true) {
  return { queue: [], history: [], auto, waiting: null };
}

// One agent's record, filled in where an older save left something out.
export function agentOf(data, address, auto = true) {
  const a = data?.agents?.[address];
  const e = emptyAgent(auto);
  if (!a) return e;
  const { drawers: _old, ...rest } = a; // drawers were saved once; they're the panel's own now
  return { ...e, ...rest, queue: a.queue ?? [], history: a.history ?? [] };
}

export function withAgent(data, address, change, auto = true) {
  const agents = { ...(data?.agents ?? {}) };
  agents[address] = change(agentOf(data, address, auto));
  return { ...(data ?? {}), agents };
}


// ---- Queue ----------------------------------------------------------------------------------------------------------

// `images`: pictures that go with this message ({ id, name, rel, path, w, h }); their paths are added when it's sent.
export function enqueue(agent, text, from, images = []) {
  const t = String(text ?? "").trim();
  if (!t && !images?.length) return agent;
  return { ...agent, queue: [...agent.queue, { id: newId(), text: t, from, ...(images?.length ? { images } : {}) }] };
}

// Takes one picture off a queued message.
export function dropImage(agent, id, imageId) {
  return { ...agent, queue: agent.queue.map((x) => (x.id === id ? { ...x, images: (x.images ?? []).filter((i) => i.id !== imageId) } : x)) };
}

export function move(agent, id, by) {
  const q = [...agent.queue], i = q.findIndex((x) => x.id === id), j = i + by;
  if (i < 0 || j < 0 || j >= q.length) return agent;
  [q[i], q[j]] = [q[j], q[i]];
  return { ...agent, queue: q };
}

export function removeQueued(agent, id) {
  return { ...agent, queue: agent.queue.filter((x) => x.id !== id) };
}

// Marks a queued message as unsendable (a placeholder with no value): the queue stops on it.
export function markStuck(agent, id, why, now = Date.now()) {
  return { ...agent, queue: agent.queue.map((x) => (x.id === id ? { ...x, stuck: why, stuckAt: now } : x)) };
}

// A message went out: it joins the history (newest last, capped) and, if it came from the queue, leaves it. The
// queue then waits for the turn it started, however it was sent.
export function sent(agent, { id, text, from, at }, max = HISTORY_MAX) {
  const history = [...agent.history, { id: newId(), text, from, at }].slice(-Math.max(1, max));
  const queue = id ? agent.queue.filter((x) => x.id !== id) : agent.queue;
  return { ...agent, history, queue, waiting: { at, sawWork: false } };
}

// ---- Sending when idle ----------------------------------------------------------------------------------------------

// Whether Enter queues the message rather than sending it now: behind messages already waiting (so they keep their
// order), while the agent needs you (it would land on its dialog), or with Send queue when idle off.
export const enterQueues = (agent, status) => agent.queue.length > 0 || status === "blocked" || !agent.auto;

// The agent's status as the queue sees it: "done" is idle (it finished; looking at it changes nothing).
export const calm = (status) => status === "idle" || status === "done";

// What the queue does for one agent now. Returns { agent (with `waiting` brought up to date), send: item | null,
// why: a short reason when it holds }.
export function step(agent, status, now) {
  let a = agent;
  if (a.waiting) {
    const w = a.waiting;
    if (status === "working" || status === "blocked") { if (!w.sawWork) a = { ...a, waiting: { ...w, sawWork: true } }; }
    else if (calm(status) && (w.sawWork || now - w.at > QUIET_MS)) a = { ...a, waiting: null };
  }
  const head = a.queue[0];
  if (!head) return { agent: a, send: null, why: "empty" };
  if (!a.auto) return { agent: a, send: null, why: "paused" };
  if (head.stuck && now - (head.stuckAt ?? 0) < RETRY_MS) return { agent: a, send: null, why: "stuck" };
  if (status === "blocked") return { agent: a, send: null, why: "needs you" };
  if (a.waiting) return { agent: a, send: null, why: "waiting for its turn to end" };
  if (!calm(status)) return { agent: a, send: null, why: "working" };
  return { agent: a, send: head, why: null };
}

// "14:02" today, "Tue 14:02" this week, else "12 Dec".
export function when(at, now = Date.now()) {
  const d = new Date(at), n = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === n.toDateString()) return hm;
  if (now - at < 6 * 86400000) return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${hm}`;
  return `${d.getDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]}`;
}
