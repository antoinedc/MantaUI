// The work-modes Schedules in the demo (`?demo&desktop&wmschedules`): the mockup's thirteen schedules in five projects with the three failed daily checks, and the page of the first (r9 `#routines`,
// `#schedule`). Served only with `wmschedules`, so no other capture moves. Active and Run now work on the in-memory copy, like every demo control.
//
// `&wmsettings=<state>` seeds the pulse's settings page ("Change it…", `work/RoutineSettingsPage.tsx`): paused, watch, custom (a cron the five repeats don't cover), inchat (it runs inside a chat),
// loading (its read never answers), loaderr (its read fails), savefail (a save the box refuses), slow (a save that never answers). Saving works on the in-memory copy, like every demo control.
//
// The Ronda pulse has six runs, the newest a real-shaped report (`routineReportFixtures.ts`), and its run pages open (`routines:run-get`); `&wmrun=long|running|needs` makes its newest run a longer
// report, a run that is running, or one that needs you (the report page's other states: nothing to report and failed are runs #48 and #49).

import type { Api } from "../../shared/api.js";
import type { RoutineDetail, RoutineInput, RoutineRun } from "../../shared/routines.js";
import { nowMs } from "../clock.js";
import { WM_RECOVERY } from "./demoRecovery.js";
import { DEMO_INLINE_IDS, WM_INLINE } from "./demoWork.js";
import { PULSE_BODY, PULSE_LONG_EXTRA, PULSE_ROUTINE_ID, pulseRuns } from "../work/routineReportFixtures.js";
import { run, schedulesFixture } from "../work/schedulesFixtures.js";

export const WM_SCHEDULES = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmschedules");

// built when first read, on the app's own clock (the demo pins it), so "Today" is today
let built: ReturnType<typeof schedulesFixture> | null = null;
const fx = () => (built ??= withPulse(schedulesFixture(nowMs()), nowMs()));
const WM_RUN = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("wmrun") : null;
const WM_SETTINGS = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("wmsettings") : null;

// what the real "Daily ronda pulse" says (shortened), as the mockup's settings page shows it
const PULSE_PROMPT = `Use $ronda-pulse for everything since the last run: new signups, new projects, who actually did something, the errors they hit, and what we should improve.

Compare against the baselines you remember. Lead with anything new or broken; say plainly when a known problem is resolved. If nothing changed, say there's nothing new.`;
const PULSE_MEMORY = `## Baselines (trailing 4 weeks)
signups/day ≈ 3 · first edit within a day ≈ 40%
## Watching
- 3-project cap: 8 refusals in 7 days, 0 upgrade-page views
- ChatGPT connect: fixed Dec 16, 5 of 5 since
## Ignore
- weekend dips; our own test accounts`;

/** The pulse's runs on its page, and its newest as the schedule's last run (the list and the page agree). */
function withPulse(f: ReturnType<typeof schedulesFixture>, now: number): ReturnType<typeof schedulesFixture> {
  const runs = pulseRuns(now);
  const newest = runs[runs.length - 1];
  if (WM_RUN === "long" && newest.report) newest.report = { ...newest.report, body: PULSE_BODY + PULSE_LONG_EXTRA };
  if (WM_RUN === "running") Object.assign(newest, { status: "running", trigger: "manual", report: null, reportCount: 0, endedAt: null, tokens: null, notifiedAt: null, memoryDiff: null, sent: undefined, startedAt: now - (4 * 60 + 12) * 1000 });
  if (WM_RUN === "needs") Object.assign(newest, { status: "needs_input", report: null, reportCount: 0, endedAt: null, tokens: null, notifiedAt: null, memoryDiff: null, sent: undefined, question: "The PostHog key in the credential file is rejected. Use the key from the Ronda .env instead?" });
  const routine = f.summary.routines.find((r) => r.id === PULSE_ROUTINE_ID);
  if (!routine) return f;
  // `wmrecovery`: the first failed check is being recovered, the second is asked about
  if (WM_RECOVERY) {
    const [first, second] = f.summary.routines.filter((r) => f.summary.lastRuns[r.id]?.status === "failed");
    if (first) first.recovery = { state: "recovering", step: "look", text: "Manta is looking into it" };
    if (second) second.recovery = { state: "asking", step: "look", text: "Waiting for your answer" };
  }
  Object.assign(routine, { prompt: PULSE_PROMPT, cron: "0 9 * * *", memoryUpdatedByRunId: newest.id });
  if (WM_SETTINGS === "paused") Object.assign(routine, { enabled: false, nextRunAt: null });
  if (WM_SETTINGS === "watch") routine.kind = "watch";
  if (WM_SETTINGS === "custom") routine.cron = "0 9 * * 1,3";
  if (WM_SETTINGS === "inchat") Object.assign(routine, { destination: { type: "session", sessionID: "ses_ronda_chat", followupId: "fu_pulse", enabledBeforeMove: true }, nextRunAt: null });
  f.summary.lastRuns[PULSE_ROUTINE_ID] = newest;
  f.details[PULSE_ROUTINE_ID] = { routine, memory: PULSE_MEMORY, runs: [...runs].reverse(), hasMore: false, stats: { runCount: 53, firstRunAt: runs[0].startedAt, avgTokens: null } };
  return f;
}

// a routine with no page of its own has just its last run: the list's Unread card opens that one
const allRuns = (): RoutineRun[] => {
  const { summary, details } = fx();
  return summary.routines.flatMap((r) => details[r.id]?.runs ?? summary.lastRuns[r.id] ?? []);
};
const queued: RoutineRun[] = [];

const detailOf = (id: string): RoutineDetail => {
  const routine = fx().summary.routines.find((r) => r.id === id);
  if (!routine) throw new Error("That schedule no longer exists.");
  const base = fx().details[id] ?? { routine, memory: "", runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } };
  const last = fx().summary.lastRuns[id];
  return { ...base, routine, runs: [...queued.filter((r) => r.routineId === id), ...(fx().details[id] ? base.runs : last ? [last] : [])] };
};

// the schedule's page reads once, the settings page after it: the states that are about the settings page's own read apply from the second read
let reads = 0;

export const demoWmSchedulesApi: Partial<Api> = {
  routinesSummary: () => Promise.resolve({ ...fx().summary, now: nowMs() }),
  routinesGet: (id: string) => {
    reads++;
    if (reads > 1 && WM_SETTINGS === "loading") return new Promise(() => {});
    if (reads > 1 && WM_SETTINGS === "loaderr") return Promise.reject(new Error("The box didn’t answer."));
    return Promise.resolve(detailOf(id));
  },
  routinesUpdate: (id: string, patch: Partial<RoutineInput>) => {
    const r = fx().summary.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new Error("That schedule no longer exists."));
    const onlySwitch = Object.keys(patch).every((k) => k === "enabled");
    if (!onlySwitch && WM_SETTINGS === "slow") return new Promise(() => {});
    if (!onlySwitch && WM_SETTINGS === "savefail") return Promise.reject(new Error("The box didn’t answer."));
    const { memory, ...fields } = patch;
    Object.assign(r, fields);
    if (memory != null && fx().details[id]) fx().details[id].memory = memory;
    return Promise.resolve({ ...r });
  },
  routinesDelete: (id: string) => {
    const all = fx().summary.routines;
    const at = all.findIndex((x) => x.id === id);
    if (at >= 0) all.splice(at, 1);
    return Promise.resolve({ deleted: at >= 0 });
  },
  routinesMoveBack: (id: string) => {
    const r = fx().summary.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new Error("That schedule no longer exists."));
    Object.assign(r, { destination: { type: "new-session" }, nextRunAt: nowMs() + 24 * 3_600_000 });
    return Promise.resolve({ ...r });
  },
  routinesRunNow: (id: string) => {
    const r = fx().summary.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new Error("That schedule no longer exists."));
    const already = queued.some((q) => q.routineId === id);
    if (!already) queued.unshift(run({ id: `queued${queued.length}`, routineId: id, routineName: r.name, projectName: r.projectName, status: "queued", queuedAt: nowMs(), startedAt: null, endedAt: null }));
    return Promise.resolve({ run: queued[0], alreadyQueued: already });
  },
  routinesRunGet: (runId: string) => {
    const found = allRuns().find((r) => r.id === runId);
    const routine = found && fx().summary.routines.find((r) => r.id === found.routineId);
    if (!found || !routine) return Promise.reject(new Error("That run no longer exists."));
    // opening a finished run reads it, as the box does
    if (found.readAt == null && !["running", "queued", "needs_input"].includes(found.status)) found.readAt = nowMs();
    const siblings = (fx().details[routine.id]?.runs ?? []).slice().sort((a, b) => a.seq - b.seq);
    const at = siblings.findIndex((r) => r.id === runId);
    const pages = WM_INLINE && found.id === fx().summary.lastRuns[PULSE_ROUTINE_ID]?.id && found.report ? [{ id: "art_demo_funnel", title: "Signup funnel · 14 – 20 Dec", createdAt: new Date(2026, 11, 20, 9, 2).getTime(), url: `${WM_INLINE}/artifact-pages/${DEMO_INLINE_IDS.funnel}` }] : undefined;
    return Promise.resolve({ ...(pages ? { pages } : {}), run: found, routine, prevRunId: at > 0 ? siblings[at - 1].id : null, nextRunId: at >= 0 && at < siblings.length - 1 ? siblings[at + 1].id : null });
  },
  routinesMarkRead: () => Promise.resolve({ updated: 0 }),
  routinesSendToChat: (input: { runId: string }) => {
    const found = allRuns().find((r) => r.id === input.runId);
    if (!found) return Promise.reject(new Error("That run no longer exists."));
    const sent = { via: "composer" as const, at: nowMs(), sessionId: "ses_ronda_chat", chatName: "Ronda", messageId: `msg_${found.id}_sent`, delivery: "delivered" as const, next: [], replied: false };
    found.sent = [...(found.sent ?? []), sent];
    return Promise.resolve({ ok: true as const, sessionId: sent.sessionId, messageId: sent.messageId, chatName: "Ronda" });
  },
  agentsOpenChat: () => Promise.reject(new Error("Not available in the demo.")),
};
