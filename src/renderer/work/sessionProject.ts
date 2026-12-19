// Which project a conversation belongs to, for the new shell's conversation (UI build plan row 15): `#n` in a reply and the task lines can name a task only when they know whose task.
//
// The box maps a project to its conversation (`agents:open-project-chat`); the renderer remembers the window the project's page last opened (`openProject`, `openSessionWindow`).
// A conversation is the project's when its window is that one. Any other conversation (Manta's own, a chat the person opened) has no project here, and nothing in it is a task link:
// a number only means something with a project (`work:item` resolves it that way).

import { resolveSessionOwner, useStore } from "../store";
import { useOpenedProject } from "../shell/openProject";

/** The project's slug when `sessionId` is the conversation the project's page opened; otherwise null. `enabled` false (the switch is off) reads nothing. */
export function useSessionProject(sessionId: string | null | undefined, enabled = true): string | null {
  const opened = useOpenedProject();
  // a primitive, so the selector's answer is stable between store changes that don't move this window
  const where = useStore((s) => {
    const owner = enabled && opened && sessionId ? resolveSessionOwner(s.projects, sessionId) : null;
    return owner ? `${owner.tmuxSession}\u0000${owner.windowIndex}` : "";
  });
  return opened && where === `${opened.tmuxSession}\u0000${opened.windowIndex}` ? opened.slug : null;
}
