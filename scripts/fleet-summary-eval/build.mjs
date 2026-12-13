// Turns a scenario into the writer's prompt WITH THE BOX'S OWN BUILDERS (`activityInputsOf` / `runningInputsOf` / `newSinceOf` / `buildPrompt`), so the
// evaluation measures the prompt that ships — and into the inputs CURRENT MAIN'S prompt takes, for the baseline (`baseline.mjs`;
// docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9, §11).
//
// A scenario describes who started something the way an author would ("you", "Manta"); the box knows only what it recorded. So here a scenario's
// "you" on a TASK and its "Manta on its own" are what the box would hold: nothing (the task has no recorded origin); a handoff Manta requested is one; and
// the owner's part is only the messages the box recorded as theirs (the scenario's own `session-started` / `steer` events, by the session's title). A
// `session-started` event is a message the box recorded as BEGINNING a chat it saw created (positive evidence); any other owner message is a `steer`
// (a message into an existing chat, with whether the work was running), including the oldest message the box still holds of a chat.

import { activityInputsOf, buildPrompt, pausedInputsOf, runningInputsOf } from "../../src/server/projectSummaries.mjs";
import { newSinceOf } from "../../src/server/projectTimeline.mjs";
import { DAY, HOUR, MIN, NOW } from "./scenarios.mjs";

/** The scenario's `by` as the box's own records would say it (null: nothing recorded). */
const RECORDED_BY = { "manta-handoff": "manta-handoff", "agent-chat": "agent-chat", routine: "routine", schedule: "schedule" };
const recordedBy = (by) => RECORDED_BY[by] ?? null;
const ASKED = { "manta-handoff": "manta", "agent-chat": "agent-chat", routine: "routine" };

/** "just now", "12 minutes ago", "3 hours ago", "3 days ago": the same words the box uses. */
export const agoWords = (ms) => {
  const min = Math.max(0, Math.round(ms / MIN));
  if (min < 60) return min <= 1 ? "just now" : `${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} ${h === 1 ? "hour" : "hours"} ago`;
  return `${Math.round(h / 24)} days ago`;
};

const sessionOf = (title) => `ses-${title}`;
const AGENT_NAMES = { dev: "Dev", pd: "Product Designer", manta: "Manta" };
const agentName = (slug) => AGENT_NAMES[slug] ?? slug;

/** A scenario event as the box's activity reader would hand it over. */
const eventOf = (e) => {
  const { ago, ...rest } = e;
  const out = { ...rest, at: NOW - ago };
  if (e.kind === "task-started") {
    const by = recordedBy(e.by);
    delete out.by;
    if (by) out.by = by;
  }
  if (e.kind === "session-started" || e.kind === "steer") {
    out.sessionId = sessionOf(e.title);
    out.messageId = `msg-${e.title}-${ago}`;
  }
  return out;
};

/** The ended tasks as `recentEnded` hands them over (with git's "in the project" word). */
const endedOf = (s) =>
  (s.events ?? [])
    .filter((e) => e.kind === "task-ended" && e.ago <= 7 * DAY)
    .sort((a, b) => a.ago - b.ago)
    .map((e) => ({ id: e.jobId ?? `j-${e.title}`, title: e.title, outcome: e.outcome, sentence: e.sentence ?? "", endedAt: NOW - e.ago, inProject: e.inProject ?? "unknown" }));

/** The Fleet rows of the running tasks, as the box's Fleet read holds them. */
const rowsOf = (s) =>
  (s.running ?? []).map((r) => ({
    key: r.jobId,
    jobId: r.jobId,
    title: r.title,
    agentSlug: r.agent,
    startedAt: NOW - r.startedAgo,
    oneLiner: r.line ?? "",
    sessionId: sessionOf(r.title),
    askedBy: ASKED[r.by] ? { by: ASKED[r.by] } : null,
  }));

/** The input of the shipping `buildPrompt` for one scenario. */
export function scenarioInput(s) {
  const activity = { events: (s.events ?? []).filter((e) => e.kind !== "task-ended").map(eventOf), stamps: (s.stamps ?? []).map((a) => NOW - a) };
  const { timeline, rhythm, userPromptIds: _ids, ...startedFrom } = activityInputsOf(activity, endedOf(s), { now: NOW, agentName });
  const seenState = s.seenState ?? "never";
  const seen = seenState === "seen" && s.seen ? { writtenAt: NOW - s.seen.writtenAgo, snapshotAt: NOW - (s.seen.snapshotAgo ?? s.seen.writtenAgo), seenAt: NOW - s.seen.seenAgo, via: "view" } : null;
  return {
    name: s.project,
    overview: "",
    running: runningInputsOf(rowsOf(s), { now: NOW, agentName, ...startedFrom }),
    paused: pausedInputsOf((s.paused ?? []).map((p) => ({ key: p.title, agentSlug: p.agent, title: p.title, pausedAt: NOW - p.pausedAgo })), agentName),
    timeline,
    rhythm,
    seen,
    seenState,
    newSince: seen ? newSinceOf(timeline, seen.snapshotAt) : [],
    decisions: (s.decisions ?? []).map((d) => `${d.title} (waiting ${agoWords(d.waitingMin * MIN).replace(/ ago$/, "")})`),
    questions: [],
    routines: s.routines ?? [],
    followups: s.followups ?? [],
    now: NOW,
  };
}

/** What CURRENT MAIN's prompt takes: running rows, ended tasks, decisions, routines and scheduled tasks — no timeline, no rhythm, no excerpt, no seen. */
export function baselineInput(s) {
  const input = scenarioInput(s);
  return {
    name: input.name,
    overview: "",
    running: input.running.map(({ by: _by, ownerWrote: _ownerWrote, stretch: _stretch, ...r }) => r),
    ended: endedOf(s).map((e) => ({ title: e.title, outcome: e.outcome, sentence: e.sentence, ago: agoWords(NOW - e.endedAt), inProject: e.inProject })),
    decisions: (s.decisions ?? []).map((d) => d.title),
    questions: [],
    routines: input.routines,
    followups: input.followups,
    now: NOW,
  };
}

/**
 * @param {"current"|"main"} mode `main`: the prompt current main ships, loaded by `loadBaseline` (baseline.mjs) and passed in as `baseline`
 */
export function buildScenarioPrompt(s, mode = "current", { baseline = null } = {}) {
  if (mode === "main") {
    if (!baseline) throw new Error("the main baseline is not loaded");
    return baseline.buildPrompt(baselineInput(s));
  }
  return buildPrompt(scenarioInput(s));
}

export const hoursAgo = (n) => n * HOUR;
