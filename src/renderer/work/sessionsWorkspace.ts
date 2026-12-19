// The workspace a project's Sessions tab lists (UI build plan row 12, P5): the tmux session that holds the project's conversation. The box is asked which one with the same call the
// Conversation tab makes (`agents:open-project-chat`: the project's newest conversation with Manta, or a first one), and the windows are then the store's, kept fresh by it. The answer is
// the project's own conversation (`mainIndex`), the one the tab marks "Main".

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Project } from "../../shared/types";
import { errText } from "../agents/agentsView";
import { fallbackAgentName } from "../agents/fleetView";
import { nowMs, useAgeTick } from "../clock";
import { useModelCatalog } from "../modelCatalog";
import { usePackageAgents } from "../packageAgents";
import { useStore } from "../store";
import { catalogueOf } from "./projectView";

export type Workspace = { tmuxSession: string; mainIndex: number };
export type WorkspaceRead = { workspace: Workspace | null; /** Its tmux session in the store, kept fresh by it. */ project: Project | null; error: string | null; loading: boolean; retry: () => void };

// What the Sessions tab resolved, per project: a session opened from it reads the same answer and asks the box nothing of its own. The tab asks again each time it is shown.
const resolved = new Map<string, Workspace>();
const heard = new Set<() => void>();
/** What the Sessions tab does once it has the answer (and what a test that mounts a session view alone does in its place). */
export const rememberWorkspace = (slug: string, ws: Workspace): void => {
  resolved.set(slug, ws);
  heard.forEach((l) => l());
};
/** Test support: forget what was resolved. */
export function resetWorkspaces(): void {
  resolved.clear();
  heard.forEach((l) => l());
}

export async function loadWorkspace(slug: string): Promise<Workspace> {
  const r = await window.api.agentsOpenProjectChat({ project: slug });
  await useStore.getState().refresh();
  const ws = { tmuxSession: r.tmuxSession, mainIndex: r.windowIndex };
  rememberWorkspace(slug, ws);
  return ws;
}

/** The project's workspace as the Sessions tab last resolved it, and its tmux session in the store. Asks the box for nothing: null until the tab has resolved it. */
export function useResolvedWorkspace(slug: string): { workspace: Workspace | null; project: Project | null } {
  const workspace = useSyncExternalStore(
    (l) => {
      heard.add(l);
      return () => void heard.delete(l);
    },
    () => resolved.get(slug) ?? null,
    () => null,
  );
  const project = useStore((s) => (workspace ? (s.projects.find((p) => p.tmuxSession === workspace.tmuxSession) ?? null) : null));
  return { workspace, project };
}

export function useProjectWorkspace(slug: string): WorkspaceRead {
  const [state, setState] = useState<{ workspace: Workspace | null; error: string | null }>({ workspace: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setState({ workspace: null, error: null });
    loadWorkspace(slug).then(
      (workspace) => alive && setState({ workspace, error: null }),
      (e: unknown) => alive && setState({ workspace: null, error: errText(e) }),
    );
    return () => {
      alive = false;
    };
  }, [slug, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const project = useStore((s) => (state.workspace ? (s.projects.find((p) => p.tmuxSession === state.workspace?.tmuxSession) ?? null) : null));
  return { ...state, project, loading: state.workspace == null && state.error == null, retry };
}

/** What the session rows say in words: the model catalogue, an agent's name, and the clock (a render each tick, never a read: "running for 28 min" moves on its own). */
export function useSessionWords(): { catalogue: Map<string, string>; agentName: (slug: string) => string; now: number } {
  const { models } = useModelCatalog();
  const catalogue = useMemo(() => catalogueOf(models), [models]);
  const { agents } = usePackageAgents();
  useAgeTick();
  return { catalogue, agentName: (s) => agents?.find((a) => a.slug === s)?.name || fallbackAgentName(s), now: nowMs() };
}
