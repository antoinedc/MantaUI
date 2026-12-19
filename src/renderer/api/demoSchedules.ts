// The work-modes Schedules in the demo (`?demo&desktop&ui=wm&wmschedules`): the mockup's thirteen schedules in five projects with the three failed daily checks, and the page of the first (r9 `#routines`,
// `#schedule`). Served only with `wmschedules`, so no other capture moves. Active and Run now work on the in-memory copy, like every demo control.

import type { Api } from "../../shared/api.js";
import type { RoutineDetail, RoutineRun } from "../../shared/routines.js";
import { nowMs } from "../clock.js";
import { run, schedulesFixture } from "../work/schedulesFixtures.js";

export const WM_SCHEDULES = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmschedules");

// built when first read, on the app's own clock (the demo pins it), so "Today" is today
let built: ReturnType<typeof schedulesFixture> | null = null;
const fx = () => (built ??= schedulesFixture(nowMs()));
const queued: RoutineRun[] = [];

const detailOf = (id: string): RoutineDetail => {
  const routine = fx().summary.routines.find((r) => r.id === id);
  if (!routine) throw new Error("That schedule no longer exists.");
  const base = fx().details[id] ?? { routine, memory: "", runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } };
  const last = fx().summary.lastRuns[id];
  return { ...base, routine, runs: [...queued.filter((r) => r.routineId === id), ...(fx().details[id] ? base.runs : last ? [last] : [])] };
};

export const demoWmSchedulesApi: Partial<Api> = {
  routinesSummary: () => Promise.resolve({ ...fx().summary, now: nowMs() }),
  routinesGet: (id: string) => Promise.resolve(detailOf(id)),
  routinesUpdate: (id: string, patch: { enabled?: boolean }) => {
    const r = fx().summary.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new Error("That schedule no longer exists."));
    if (patch.enabled != null) r.enabled = patch.enabled;
    return Promise.resolve(r);
  },
  routinesRunNow: (id: string) => {
    const r = fx().summary.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new Error("That schedule no longer exists."));
    const already = queued.some((q) => q.routineId === id);
    if (!already) queued.unshift(run({ id: `queued${queued.length}`, routineId: id, routineName: r.name, projectName: r.projectName, status: "queued", queuedAt: nowMs(), startedAt: null, endedAt: null }));
    return Promise.resolve({ run: queued[0], alreadyQueued: already });
  },
  agentsOpenChat: () => Promise.reject(new Error("Not available in the demo.")),
};
