// ks-chat's presets and placeholders: the chat panel (ks-chat) and the settings panel (ks-settings) both edit the
// list, kept in shared state "ks-chat" as `presets`. Pure (no Herdr calls), so node can test it.
// Source of truth: shared/chatpresets.js; scripts/install.sh copies it into each mod's lib/.

export const DEFAULT_PRESETS = [
  { id: "p-tests", name: "Run tests", text: "Run the tests and fix what fails.", pinned: true, pinnedAt: 1 },
  { id: "p-pr", name: "Open a PR", text: "Open a draft PR for {branch} and paste the link here.", pinned: true, pinnedAt: 2 },
  { id: "p-continue", name: "Continue", text: "Continue where you left off." },
  { id: "p-summary", name: "Summarise", text: "Summarise what you changed on {branch} and why, in five lines." },
  { id: "p-commit", name: "Commit and push", text: "Commit with a clear message, then push {branch}." },
  { id: "p-ci", name: "Check CI", text: "Check CI on {pr} and fix any failure." },
];

// The placeholders a message can hold, and what each is.
export const PLACEHOLDERS = [
  { key: "branch", about: "the agent's branch" },
  { key: "repo", about: "the repo's folder name" },
  { key: "pr", about: "the branch's open PR (its link)" },
  { key: "ticket", about: "an issue id in the branch name, such as WEB-42" },
  { key: "cwd", about: "the agent's folder" },
];

export const presetsOf = (data) => (Array.isArray(data?.presets) ? data.presets : DEFAULT_PRESETS);
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// Pins one preset; with two already pinned, the one pinned first gives way.
export function togglePin(presets, id) {
  const list = presets.map((p) => ({ ...p }));
  const p = list.find((x) => x.id === id);
  if (!p) return presets;
  if (p.pinned) { p.pinned = false; delete p.pinnedAt; return list; }
  const on = list.filter((x) => x.pinned).sort((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0));
  if (on.length >= 2) { on[0].pinned = false; delete on[0].pinnedAt; }
  p.pinned = true; p.pinnedAt = Date.now();
  return list;
}

// A name from the text when none is given: its first three words.
const nameFor = (name, text) => String(name ?? "").trim() || String(text).trim().split(/\s+/).slice(0, 3).join(" ");

export function addPreset(presets, name, text) {
  const t = String(text ?? "").trim();
  if (!t) return presets;
  return [...presets, { id: newId(), name: nameFor(name, t), text: t }];
}

export function updatePreset(presets, id, name, text) {
  const t = String(text ?? "").trim();
  if (!t) return presets;
  return presets.map((p) => (p.id === id ? { ...p, name: nameFor(name, t), text: t } : p));
}

export const removePreset = (presets, id) => presets.filter((p) => p.id !== id);

export function movePreset(presets, id, by) {
  const list = [...presets], i = list.findIndex((p) => p.id === id), j = i + by;
  if (i < 0 || j < 0 || j >= list.length) return presets;
  [list[i], list[j]] = [list[j], list[i]];
  return list;
}
