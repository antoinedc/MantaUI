// What the new conversation shares with its rows (UI build plan row 15): which project it is, and the project's tasks as the box lists them (`work:project`, `work:activity`), so a line
// about a run can say which task it is and which agent and model ran it. Mounted once by Transcript, always (the same tree with the switch on or off); with it off, or for a conversation
// that is no project's, nothing is read and the context holds no project and an empty index.
//
// The project's artifacts ride along (`artifacts:all {projects:[slug]}`), for the compact card under the reply that delivers one (artifactMatch.ts).
//
// No polling: the reads are hint-driven (`useWorkRead`). Over the box's own clock a window of the last six and a half days is asked for, inside the feed's seven-day limit.

import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { ArtifactRow } from "../../shared/workTypes";
import { TaskProjectContext, forgetUnknownTasks } from "./chatRefs";
import { useSessionProject } from "./sessionProject";
import { EMPTY_INDEX, resolveTask, type TaskFacts, type TaskIndex, type TaskQuery } from "./taskIndex";
import { useWorkRead, workHintSubscriptions } from "./useWorkRead";

const NO_ROWS: readonly ArtifactRow[] = [];
const TaskIndexContext = createContext<TaskIndex>(EMPTY_INDEX);
const ArtifactsContext = createContext<readonly ArtifactRow[]>(NO_ROWS);

const DAY_MS = 24 * 3600 * 1000;
const ACTIVITY_WINDOW_MS = 6.5 * DAY_MS;
const ACTIVITY_LIMIT = 100;
const ARTIFACTS_LIMIT = 50;

export function WorkChatProvider({ sessionId, enabled, children }: { sessionId: string; enabled: boolean; children: ReactNode }) {
  const project = useSessionProject(sessionId, enabled);
  const api = window.api as Partial<typeof window.api> | undefined;
  const canRead = project != null && typeof api?.workProject === "function" && typeof api?.workActivity === "function";
  const now = useWorkRead(canRead ? () => window.api.workProject({ project: project! }) : null, project, { project: project ?? undefined });
  const activity = useWorkRead(
    canRead ? () => window.api.workActivity({ project: project!, after: Date.now() - ACTIVITY_WINDOW_MS, limit: ACTIVITY_LIMIT }) : null,
    project,
    { project: project ?? undefined },
  );
  // a task filed since a `#n` was checked makes it a link: the box's hint for this project asks again about the numbers that were not tasks
  useEffect(() => {
    if (!project) return;
    const offs = workHintSubscriptions({ project }, () => forgetUnknownTasks(project));
    return () => offs.forEach((off) => off());
  }, [project]);
  const canArtifacts = project != null && typeof api?.artifactsAll === "function";
  const artifacts = useWorkRead(canArtifacts ? () => window.api.artifactsAll({ projects: [project!], limit: ARTIFACTS_LIMIT }) : null, project, { project: project ?? undefined, artifacts: true });
  const index = useMemo<TaskIndex>(() => (now.data || activity.data ? { now: now.data?.now ?? [], activity: activity.data?.rows ?? [] } : EMPTY_INDEX), [now.data, activity.data]);
  return (
    <TaskProjectContext.Provider value={project}>
      <TaskIndexContext.Provider value={index}>
        <ArtifactsContext.Provider value={artifacts.data?.rows ?? NO_ROWS}>{children}</ArtifactsContext.Provider>
      </TaskIndexContext.Provider>
    </TaskProjectContext.Provider>
  );
}

/** The task a line is about, when the box's lists say so (see taskIndex.ts); null for a conversation with no project and for a run the lists can't tell. A scan of at most a few hundred rows. */
export function useTaskFacts(q: TaskQuery | null): TaskFacts | null {
  const index = useContext(TaskIndexContext);
  return q ? resolveTask(index, q) : null;
}

/** The project's newest artifacts (empty for a conversation with no project, and where the box can't list them). */
export const useProjectArtifacts = (): readonly ArtifactRow[] => useContext(ArtifactsContext);
