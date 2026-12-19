// The workspace a project's Sessions tab lists (UI build plan row 12, P5): the tmux session that holds the project's conversation. The box is asked which one with the same call the
// Conversation tab makes (`agents:open-project-chat`: the project's newest conversation with Manta, or a first one), and the windows are then the store's, kept fresh by it. The answer is
// the project's own conversation (`mainIndex`), the one the tab marks "Main".

import { useCallback, useEffect, useState } from "react";
import { errText } from "../agents/agentsView";
import { useStore } from "../store";

export type Workspace = { tmuxSession: string; mainIndex: number };
export type WorkspaceRead = { workspace: Workspace | null; error: string | null; loading: boolean; retry: () => void };

export async function loadWorkspace(slug: string): Promise<Workspace> {
  const r = await window.api.agentsOpenProjectChat({ project: slug });
  await useStore.getState().refresh();
  return { tmuxSession: r.tmuxSession, mainIndex: r.windowIndex };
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
  return { ...state, loading: state.workspace == null && state.error == null, retry };
}
