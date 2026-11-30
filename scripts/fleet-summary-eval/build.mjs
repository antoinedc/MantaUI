// Turns a scenario into the writer's prompt WITH THE BOX'S OWN BUILDERS (`buildTimeline` / `newSinceOf` / `buildPrompt`), so the evaluation measures the
// prompt that ships — and into the inputs the OLD prompt takes, for the baseline (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9, §11).

import { buildTimeline, newSinceOf } from "../../src/server/projectTimeline.mjs";
import { buildPrompt } from "../../src/server/projectSummaries.mjs";
import { buildLegacyPrompt } from "./legacyPrompt.mjs";
import { DAY, HOUR, MIN, NOW } from "./scenarios.mjs";

const AGENT_NAMES = { dev: "Dev", pd: "Product Designer", manta: "Manta" };

/** "just now", "12 minutes ago", "3 hours ago", "3 days ago": the same words the box uses. */
export const agoWords = (ms) => {
  const min = Math.max(0, Math.round(ms / MIN));
  if (min < 60) return min <= 1 ? "just now" : `${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} ${h === 1 ? "hour" : "hours"} ago`;
  return `${Math.round(h / 24)} days ago`;
};

const eventOf = (e) => {
  const { ago, ...rest } = e;
  const out = { ...rest, at: NOW - ago };
  if (e.kind === "task-started") out.agent = AGENT_NAMES[e.agentSlug] ?? e.agentSlug ?? null;
  if (e.kind === "session-started" || e.kind === "steer") {
    out.sessionId = `ses-${e.title}`;
    out.messageId = `msg-${e.title}-${ago}`;
  }
  return out;
};

/** The input of the shipping `buildPrompt` for one scenario. */
export function scenarioInput(s) {
  const { timeline, rhythm } = buildTimeline((s.events ?? []).map(eventOf), { stamps: (s.stamps ?? []).map((a) => NOW - a), now: NOW });
  const stretchOf = (at) => (rhythm.stretchStartedAt == null || at >= rhythm.stretchStartedAt ? "this" : "earlier");
  const running = [...(s.running ?? [])]
    .sort((a, b) => a.startedAgo - b.startedAgo)
    .map((r, i) => ({ n: i + 1, agent: r.agent, title: r.title, line: r.line ?? "", checklist: [], minutes: Math.round(r.startedAgo / MIN), branch: null, by: r.by, stretch: stretchOf(NOW - r.startedAgo) }));
  const seen = s.seen ? { title: s.seen.title, short: s.seen.short, details: s.seen.details ?? [], writtenAt: NOW - s.seen.writtenAgo, seenAt: NOW - s.seen.seenAgo, via: "view" } : null;
  const seenState = s.seenState ?? "never";
  return {
    name: s.project,
    overview: "",
    running,
    paused: (s.paused ?? []).map((p) => ({ agent: p.agent, title: p.title, pausedAt: NOW - p.pausedAgo })),
    timeline,
    rhythm,
    seen: seenState === "seen" ? seen : null,
    seenState,
    newSince: seenState === "seen" && seen ? newSinceOf(timeline, seen.writtenAt) : [],
    decisions: (s.decisions ?? []).map((d) => `${d.title} (waiting ${agoWords(d.waitingMin * MIN).replace(/ ago$/, "")})`),
    questions: [],
    routines: s.routines ?? [],
    followups: s.followups ?? [],
    previous: seenState === "unknown" && s.previous ? { ...s.previous, writtenAt: NOW - s.previous.writtenAgo } : null,
    now: NOW,
  };
}

/** What the OLD prompt took (before the relevance work): running rows, ended tasks, decisions, routines, scheduled tasks and the previous TEXT. */
export function legacyInput(s) {
  const ended = (s.events ?? [])
    .filter((e) => e.kind === "task-ended" && e.ago <= 7 * DAY)
    .sort((a, b) => a.ago - b.ago)
    .map((e) => ({ title: e.title, outcome: e.outcome, sentence: e.sentence ?? "", ago: agoWords(e.ago), inProject: e.inProject ?? "unknown" }));
  const previous = s.previous ?? (s.seen ? { title: s.seen.title, short: s.seen.short, details: s.seen.details ?? [] } : null);
  return {
    name: s.project,
    overview: "",
    running: [...(s.running ?? [])].sort((a, b) => a.startedAgo - b.startedAgo).map((r, i) => ({ n: i + 1, agent: r.agent, title: r.title, line: r.line ?? "", checklist: [], minutes: Math.round(r.startedAgo / MIN), branch: null })),
    ended,
    decisions: (s.decisions ?? []).map((d) => d.title),
    questions: [],
    routines: s.routines ?? [],
    followups: s.followups ?? [],
    previous: previous ? { title: previous.title, short: previous.short, details: previous.details ?? [] } : null,
    now: NOW,
  };
}

/** @param {"current"|"legacy"} mode */
export function buildScenarioPrompt(s, mode = "current") {
  return mode === "legacy" ? buildLegacyPrompt(legacyInput(s)) : buildPrompt(scenarioInput(s));
}

export const hoursAgo = (n) => n * HOUR;
