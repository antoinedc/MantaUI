// How the box feeds the project feed (feed.mjs): the readers behind its seams, each small and given what it reads, so index.mjs only names them.
import { createWorkFeed, storeVersion } from "./feed.mjs";

/**
 * The last-looked mark of a project (W3's `project_mark` table), read through one cheap lookup by key. Until that table exists in the store the
 * answer is null (never looked), which makes Earlier show the last 24 hours. The table is asked about once per process once it is there.
 */
export function createMarkReader(handle) {
  let present = false;
  return (project) => {
    if (!present) {
      if (!handle.get("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='project_mark'")) return null;
      present = true;
    }
    return handle.get("SELECT last_looked_at AS at FROM project_mark WHERE project_slug=?", project)?.at ?? null;
  };
}

/** Every project's routines with their next run, from the routines engine's read of its list (the feed caches it for a minute). */
export function createScheduledReader({ scheduledWork, projectOf }) {
  return async () => {
    const out = [];
    for (const r of (await scheduledWork())?.routines ?? []) {
      const project = r.directory ? await projectOf(r.directory) : null;
      if (project) out.push({ project, id: r.id, name: r.name, nextAt: r.nextAt ?? null });
    }
    return out;
  };
}

/** Each agent's configured model by slug (the model a queued task will run on when its record names none). */
export function createAgentModelReader(listAgents) {
  return async () => Object.fromEntries((await listAgents()).filter((a) => a?.slug).map((a) => [a.slug, a.model ?? null]));
}

/**
 * @param {{ store: { trackerHandle(): object }, artifacts: object, liveLine: (jobId: string) => string|null, scheduledWork: Function, projectOfDirectory: Function,
 *   listAgents: Function, versionOf?: (project: string) => number, lastLooked?: Function, statusBlock?: Function }} deps
 */
export function createBoxWorkFeed({ store, artifacts, liveLine, scheduledWork, projectOfDirectory, listAgents, versionOf, lastLooked, statusBlock = null }) {
  const handle = store.trackerHandle();
  const version = storeVersion(handle);
  return createWorkFeed({
    handle, artifacts, liveLine, statusBlock,
    versionOf: versionOf ?? (() => version()),
    lastLooked: lastLooked ?? createMarkReader(handle),
    scheduled: createScheduledReader({ scheduledWork, projectOf: async (directory) => (await projectOfDirectory(directory))?.slug ?? null }),
    agentModels: createAgentModelReader(listAgents),
  });
}
