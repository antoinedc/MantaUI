// Which artifact the two artifact side panels show (UI build plan row 7 and row 8; round 7 §3.4, 7b). One Context panel and one Read panel for the whole app, drawn by `ArtifactPanels` (App
// mounts it once, like the task panel): anything that names an artifact opens its Context with `openArtifactContext` (the title of every artifact row, and the chat card of P6 part 2), and
// a Read action opens the report with `openArtifactRead`. Nothing else is needed: the Context panel reads `artifacts:get` itself.

import { useSyncExternalStore } from "react";
import type { ArtifactResearch, ArtifactRow } from "../../shared/workTypes";

/** What a Read action hands over: the report's words, with the row's own line (agent, model, time) under the title, and the research-library entry its task saved (a research report). */
export type ArtifactReading = { title: string; subtitle: string; body: string; research?: ArtifactResearch };

let context: ArtifactRow | null = null;
let reading: ArtifactReading | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Show this artifact's Context (what it is, the request it answers, what to do with it). The row gives the panel its heading at once while the read is out. */
export function openArtifactContext(row: ArtifactRow): void {
  context = row;
  emit();
}

export function closeArtifactContext(): void {
  if (context == null) return;
  context = null;
  emit();
}

/** Show a report in the Read panel. */
export function openArtifactRead(next: ArtifactReading): void {
  reading = next;
  emit();
}

export function closeArtifactRead(): void {
  if (reading == null) return;
  reading = null;
  emit();
}

export const useArtifactContextRow = (): ArtifactRow | null => useSyncExternalStore(subscribe, () => context, () => null);
export const useArtifactReading = (): ArtifactReading | null => useSyncExternalStore(subscribe, () => reading, () => null);
