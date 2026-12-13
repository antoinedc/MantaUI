// What happened in each project, from the box's own records (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.1, §5.2, §11):
// the raw material of the summary writer's timeline. One pass answers for EVERY project:
//   - the tasks' starts and ends (the agents engine's `jobEvents`),
//   - routine runs (the routines engine's `routineRuns`),
//   - the prompt-origin store's rows: the owner's message the box recorded as BEGINNING a chat it saw created ("you started a new chat"; positive
//     evidence only — the oldest row that survives pruning, or a chat that predates recording, is not that), every other message of the owner into a
//     session ("you wrote to …", with whether the session was running when it was sent), and scheduled prompts ("a scheduled task ran");
//     every other origin only contributes its TIME (it counts for the project's rhythm, nothing else).
// Titles, times, ids and outcome words only — never a message text (the writer reads at most six excerpts later, through its own screened reader),
// never a prompt, file, diff or branch. A session whose folder is not known, or not in a project, is dropped: never guessed.

const NO_TITLE = "a chat";
/** What one project may hold of the window: its newest events and its newest other-activity times. A busy project is capped on its OWN, never at the cost of another's. */
export const PROJECT_EVENT_CAP = 500;
export const PROJECT_STAMP_CAP = 3000;

/**
 * @param {object} d
 * @param {(sinceMs: number) => {rows: Array<{messageID: string, sessionID: string, origin: string, at: number, busy: boolean|null, first: boolean}>, stamps?: Array<{sessionID: string, at: number}>}} d.promptRows
 *   the prompt-origin store's `activitySince`: the window's owner and scheduled prompts as rows and every other origin's time as stamps (bounded by TIME,
 *   not by a box-wide row count)
 * @param {(sinceMs: number) => Promise<Record<string, object[]>>} d.jobEvents the agents engine's `projectJobEvents`
 * @param {(sinceMs: number) => Promise<Array<{id: string, name: string, directory: string, startedAt: number, endedAt: number|null, status: string}>>} d.routineRuns
 * @param {(sessionId: string) => {title: string, directory: string}|null} d.sessionInfo a session's title and folder, from what the box already holds
 * @param {(directory: string) => Promise<string|null>} d.projectOfDirectory the project owning a folder (the registry's own lookup)
 * @param {() => number} [d.now]
 * @param {(...a: any[]) => void} [d.log]
 * @returns {(sinceMs: number) => Promise<Record<string, {events: object[], stamps: number[]}>>}
 */
export function createProjectActivity({ promptRows, jobEvents, routineRuns, sessionInfo, projectOfDirectory, log = (...a) => console.warn(...a) }) {
  return async function projectActivity(sinceMs) {
    const out = {};
    const slot = (slug) => (out[slug] ??= { events: [], stamps: [] });

    // The three reads start together; a failed one leaves its part empty and the other two stand (never a stopped pass).
    const guarded = async (what, read, fallback) => {
      try {
        return (await read()) ?? fallback;
      } catch (e) {
        log(`[project-activity] couldn't read the ${what}:`, e?.message ?? e);
        return fallback;
      }
    };
    const [prompts, jobs, runs] = await Promise.all([
      guarded("prompts", async () => promptRows(sinceMs), { rows: [], stamps: [] }),
      guarded("tasks", () => jobEvents(sinceMs), {}),
      guarded("routine runs", () => routineRuns(sinceMs), []),
    ]);

    // Every folder the sessions and runs name is placed on its project ALL AT ONCE, one lookup per distinct folder — never one await per row.
    const infoOf = new Map();
    const infoFor = (sessionId) => {
      if (!infoOf.has(sessionId)) infoOf.set(sessionId, sessionInfo(sessionId));
      return infoOf.get(sessionId);
    };
    const dirs = new Set();
    for (const r of prompts.rows ?? []) dirs.add(infoFor(r.sessionID)?.directory);
    for (const st of prompts.stamps ?? []) dirs.add(infoFor(st.sessionID)?.directory);
    for (const run of Array.isArray(runs) ? runs : []) dirs.add(run.directory);
    const slugOfDir = new Map();
    await Promise.all(
      [...dirs]
        .filter((dir) => typeof dir === "string" && dir)
        .map(async (dir) => {
          let slug = null;
          try {
            slug = (await projectOfDirectory(dir)) || null;
          } catch {
            slug = null;
          }
          slugOfDir.set(dir, slug);
        }),
    );
    const projectOf = (dir) => (typeof dir === "string" && dir ? (slugOfDir.get(dir) ?? null) : null);

    // 1. the owner's prompts, scheduled prompts, and every other prompt's time. The owner's words: ONLY a prompt the box recorded with the `user`
    // origin; any other origin (and a prompt with no record) is never the owner's.
    for (const r of prompts.rows ?? []) {
      const info = infoFor(r.sessionID);
      const slug = projectOf(info?.directory);
      if (!slug) continue;
      const title = String(info?.title ?? "").trim() || NO_TITLE;
      const s = slot(slug);
      s.stamps.push(r.at);
      if (r.origin === "user") {
        if (r.first) s.events.push({ kind: "session-started", at: r.at, by: "you", title, sessionId: r.sessionID, messageId: r.messageID });
        else s.events.push({ kind: "steer", at: r.at, by: "you", title, sessionId: r.sessionID, messageId: r.messageID, whileWorking: r.busy });
      } else if (r.origin === "schedule") {
        s.events.push({ kind: "scheduled-run", at: r.at, by: "schedule", title, sessionId: r.sessionID, messageId: r.messageID });
      }
    }
    // every other origin: a time on the project of its session (no folder / no project: dropped, never guessed)
    for (const st of prompts.stamps ?? []) {
      const slug = projectOf(infoFor(st.sessionID)?.directory);
      if (slug) slot(slug).stamps.push(st.at);
    }

    // 2. the tasks (already by project)
    for (const [slug, events] of Object.entries(jobs ?? {})) if (Array.isArray(events)) slot(slug).events.push(...events);

    // 3. routine runs: one event per run, at its end (at its start while it still runs)
    for (const run of Array.isArray(runs) ? runs : []) {
      const slug = projectOf(run.directory);
      if (slug) slot(slug).events.push({ kind: "routine-run", at: run.endedAt ?? run.startedAt, by: "routine", title: run.name, outcome: run.status, runId: run.id });
    }
    // each project is capped on its own: its newest events (for the timeline and the steers collapse) and its newest times (for the rhythm)
    for (const p of Object.values(out)) {
      if (p.events.length > PROJECT_EVENT_CAP) p.events = p.events.sort((a, b) => b.at - a.at).slice(0, PROJECT_EVENT_CAP);
      if (p.stamps.length > PROJECT_STAMP_CAP) p.stamps = p.stamps.sort((a, b) => b - a).slice(0, PROJECT_STAMP_CAP);
    }
    return out;
  };
}

/**
 * A session's title and folder from what the box already holds: the sidebar's session tree (a window's name, a nested session's title) and the
 * windows' own folders, with the box's session → folder cache first. Built from one snapshot of the projects; `null` for a session it knows
 * nothing about (and no cached folder).
 * @param {Array<{windows?: object[], tree?: object[]}>|null|undefined} projects
 * @param {(sessionId: string) => string} directoryOf the cached folder of a session ("" when unknown)
 * @returns {(sessionId: string) => {title: string, directory: string}|null}
 */
export function buildSessionLookup(projects, directoryOf) {
  const titles = new Map();
  const windowDirs = new Map();
  const walk = (nodes) => {
    for (const n of Array.isArray(nodes) ? nodes : []) {
      if (n?.sessionId && !titles.has(n.sessionId)) titles.set(n.sessionId, String(n.title ?? ""));
      walk(n?.children);
    }
  };
  for (const p of Array.isArray(projects) ? projects : []) {
    for (const w of p?.windows ?? []) if (w?.opencodeSessionId && w.paneCurrentPath) windowDirs.set(w.opencodeSessionId, w.paneCurrentPath);
    walk(p?.tree);
  }
  return (sessionId) => {
    let cached = "";
    try {
      cached = directoryOf(sessionId) || "";
    } catch {
      cached = "";
    }
    const directory = cached || windowDirs.get(sessionId) || "";
    if (!titles.has(sessionId) && !directory) return null;
    return { title: titles.get(sessionId) ?? "", directory };
  };
}
