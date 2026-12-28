// How the box feeds the project feed (feed.mjs): the readers behind its seams, each small and given what it reads, so index.mjs only names them.
import { createWorkFeed } from "./feed.mjs";
import { SQL as MARK_SQL } from "./projectMark.mjs";

/** The last-looked mark of a project (W3's `project_mark`): one lookup by key; null when the project was never looked at. */
export function createMarkReader(handle) {
  return (project) => handle.get(MARK_SQL.markOf, project)?.last_looked_at ?? null;
}

/** W3's status snapshot, as the project read's `status` and `facts` (null for a project the registry doesn't list). */
export function createStatusBlock(reads) {
  return async (project) => {
    const snapshot = await reads.snapshot();
    const entry = snapshot.home.projects.find((p) => p.slug === project);
    return entry ? { status: snapshot.rule[project] ?? null, facts: entry.facts } : null;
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
 * @param {{ store: { trackerHandle(): object }, versions: { of: (project: string) => number }, statusReads?: object, artifacts: object, liveLine: (jobId: string) => string|null,
 *   scheduledWork: Function, projectOfDirectory: Function, listAgents: Function, handed?: object|null }} deps
 */
export function createBoxWorkFeed({ store, versions, statusReads = null, artifacts, liveLine, scheduledWork, projectOfDirectory, listAgents, handed = null, recovery = null, now = Date.now }) {
  const handle = store.trackerHandle();
  return createWorkFeed({
    handle, artifacts, liveLine, handed, recovery, now,
    versionOf: (project) => versions.of(project),
    lastLooked: createMarkReader(handle),
    statusBlock: statusReads ? createStatusBlock(statusReads) : null,
    scheduled: createScheduledReader({ scheduledWork, projectOf: async (directory) => (await projectOfDirectory(directory))?.slug ?? null }),
    agentModels: createAgentModelReader(listAgents),
  });
}
