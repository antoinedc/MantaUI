// Which task the side panel shows (UI build plan row 5). One panel for the whole app, drawn by `WorkTaskPanel` (mounted once by App): anything that names a task opens it with
// `openWorkItem` — an Activity row, a `#n` in the new screens, and (P6 part 2) a `#n` in the conversation. Nothing else is needed: the panel reads `work:item` itself.

import { useSyncExternalStore } from "react";
import type { RunDetail } from "./runDetail";

export type WorkItemRef = {
  /** The item's id (`itm_…`), or its number (then `project` says whose). */
  item: string | number;
  /** The project's slug: lets a number resolve, and keeps the panel's reads to that project's hints. */
  project?: string;
  /** What the row already knows, so the panel has its heading at once while the read is out. */
  number?: number | null;
  title?: string;
  /** A chip in the conversation opened it for this run: "Open session" opens this run's session (not the task's newest), and the run's report is drawn under the facts. */
  run?: RunDetail;
};

let current: WorkItemRef | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Show this task in the side panel (another task replaces the one shown). */
export function openWorkItem(ref: WorkItemRef): void {
  current = ref;
  emit();
}

export function closeWorkItem(): void {
  if (current == null) return;
  current = null;
  emit();
}

/** The task the panel is showing; null when it is closed. */
export const useWorkItemRef = (): WorkItemRef | null => useSyncExternalStore(subscribe, () => current, () => null);
