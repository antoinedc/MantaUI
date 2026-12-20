// Which page the page panel shows (HTML artifacts step 1): one panel for the whole app, drawn by `PagePanel` (App mounts it once, like the artifact panels). A page is opened from its artifact row only
// (an Artifacts row, a Ready row, the chat's artifact card: `readyView.perform` calls `openArtifactPage`); there is no address to type and nothing else names a page.

import { useSyncExternalStore } from "react";
import type { ArtifactRow } from "../../shared/workTypes";

let page: ArtifactRow | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Show this page (the row's own version). Opening another page, or the same one again, replaces what is shown. */
export function openArtifactPage(row: ArtifactRow): void {
  page = row;
  emit();
}

export function closeArtifactPage(): void {
  if (page == null) return;
  page = null;
  emit();
}

export const usePageRow = (): ArtifactRow | null => useSyncExternalStore(subscribe, () => page, () => null);
