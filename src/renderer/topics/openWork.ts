// "Open" on an Agent work row: the same open the sidebar's Agent work line performs (the box makes or finds the session's window,
// then the window is selected). Awaited; a failure is reported by the caller as a message beside the row.

import { useStore } from "../store";

export const OPEN_WORK_FAILED = "Couldn't open this session.";

export async function openWorkSession(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await window.api.sessionsMaterialize({ sessionId });
    if (!res) return { ok: false, error: OPEN_WORK_FAILED };
    if (res.ok === false) return { ok: false, error: res.message || OPEN_WORK_FAILED };
    const st = useStore.getState();
    const has = () => useStore.getState().projects.find((p) => p.tmuxSession === res.project)?.windows.some((w) => w.index === res.windowIndex) === true;
    if (!has()) await st.refresh();
    if (!has()) return { ok: false, error: OPEN_WORK_FAILED };
    await useStore.getState().activateWindow(res.project, res.windowIndex);
    return { ok: true };
  } catch {
    return { ok: false, error: OPEN_WORK_FAILED };
  }
}
