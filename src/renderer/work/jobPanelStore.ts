// Which background job the side panel shows when the job belongs to no tracker item (a chip in the conversation opens the item's task panel instead whenever the box says which item it is).
// One panel for the whole app, drawn by `JobPanel` (App mounts it once, like the task panel). `openJobPanel` hands over what the chip already knows; the panel reads the live job from the store.

import { useSyncExternalStore } from "react";
import type { LineState } from "./taskLines";
import type { RunDetail } from "./runDetail";

export type JobPanelRef = {
  title: string;
  /** What the chip said when it was pressed; a job that has ended since is read from the store. */
  state: LineState;
  /** When the conversation saw the job (ms since the epoch). */
  at: number | null;
  /** The model as recorded ("provider/model"), when the call or the job carried it. */
  model: string | null;
  run: RunDetail;
};

let current: JobPanelRef | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function openJobPanel(ref: JobPanelRef): void {
  current = ref;
  emit();
}

export function closeJobPanel(): void {
  if (current == null) return;
  current = null;
  emit();
}

export const useJobPanelRef = (): JobPanelRef | null => useSyncExternalStore(subscribe, () => current, () => null);
