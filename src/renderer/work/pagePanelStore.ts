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

/** The open panel's say before it closes: null closes at once; otherwise it closes when this resolves true (what is being typed on a mockup is taken in first). */
type Hold = () => Promise<boolean> | null;
let hold: Hold | null = null;
export const setPageHold = (next: Hold | null): void => void (hold = next);

export function closeArtifactPage(): void {
  if (page == null) return;
  const closing = page;
  const close = () => {
    if (page !== closing) return;
    page = null;
    emit();
  };
  const wait = hold?.();
  if (wait) void wait.then((ok) => ok && close());
  else close();
}

export const usePageRow = (): ArtifactRow | null => useSyncExternalStore(subscribe, () => page, () => null);
