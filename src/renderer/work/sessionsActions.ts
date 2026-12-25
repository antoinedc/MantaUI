// What the Sessions tab's header does (UI build plan row 12, P5; A5.4). New chat is the sidebar "+" (a new-session draft in the workspace, which the store opens over the page).

import { useStore } from "../store";

/**
 * New chat: the same draft the sidebar's "+" makes, in the workspace Sessions lists. With `slug` (a box with `project-start-1`) it starts in the project's
 * own folder, which the box says: the workspace's first window can be another project's (chats living in Manta's shared space). Throws the box's sentence,
 * and then opens nothing.
 */
export async function newChat(tmuxSession: string, slug: string | null): Promise<void> {
  const folder = slug ? (await window.api.projectsStartTarget({ project: slug })).folder : null;
  const store = useStore.getState();
  const id = store.createDraft({ projectName: tmuxSession });
  if (folder) store.updateDraft(id, { cwd: folder });
}
