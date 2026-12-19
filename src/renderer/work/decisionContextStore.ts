// Which decision the Context panel shows (UI build plan row 7, P4). One panel for the whole app, drawn by `DecisionContextPanel` (App mounts it once, like the task and artifact panels): the
// question of every decision card opens it with `openDecisionContext`. The panel reads `needs:context` itself; what the card already knows (its words, its task) is handed over here, so
// the panel has its heading at once and a decision whose context isn't written has words to show.

import { useSyncExternalStore } from "react";
import type { Decision } from "./needsCards";

/** What the panel needs of a decision: the key to read, its heading and own words, and the task it is about. */
export type DecisionContextRef = {
  key: string;
  title: string;
  own: string;
  project: string | null;
  /** The task the decision is about (a tracker hold's): "Open #n". */
  item: { id: string; number: number | null } | null;
};

let current: DecisionContextRef | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The panel's ref for a decision, or null when the box named no key for it (nothing to read: no panel). */
export function contextRefOf(d: Decision): DecisionContextRef | null {
  if (!d.contextKey) return null;
  const w = d.source.kind === "wait" ? d.source.wait : null;
  return { key: d.contextKey, title: d.title, own: d.own, project: d.project, item: w?.itemId ? { id: w.itemId, number: w.number } : null };
}

export function openDecisionContext(ref: DecisionContextRef): void {
  current = ref;
  emit();
}

export function closeDecisionContext(): void {
  if (current == null) return;
  current = null;
  emit();
}

export const useDecisionContextRef = (): DecisionContextRef | null => useSyncExternalStore(subscribe, () => current, () => null);
