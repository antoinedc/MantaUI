// What the task panel and the job panel keep the same way: which one thing the panel shows (null: closed), opened and closed from anywhere, read by the one component App mounts for it.

import { useSyncExternalStore } from "react";

export function createPanelStore<T>(): { open: (ref: T) => void; close: () => void; use: () => T | null } {
  let current: T | null = null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  };
  return {
    open(ref) {
      current = ref;
      emit();
    },
    close() {
      if (current == null) return;
      current = null;
      emit();
    },
    use: () => useSyncExternalStore(subscribe, () => current, () => null),
  };
}
