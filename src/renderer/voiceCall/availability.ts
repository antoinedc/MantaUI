// Whether Talk is drawn: the box says voice is available (`voice:status`) AND this is a Mac (spec §5.1). Anything else (voice off, no key, an older box that doesn't know the channel, a box that
// can't be reached) draws nothing.

import { useSyncExternalStore } from "react";
import { IS_MAC } from "../platform";

let available = false;
let asked = 0;
const listeners = new Set<() => void>();
const set = (next: boolean) => {
  if (next === available) return;
  available = next;
  for (const l of listeners) l();
};

/** Ask the box again (app start, a new transport, a reconnect). The newest answer wins. */
export async function refreshVoiceStatus(): Promise<void> {
  const mine = ++asked;
  const mac = IS_MAC;
  if (!mac || typeof window.api?.voiceStatus !== "function") return set(false);
  try {
    const status = await window.api.voiceStatus();
    if (mine === asked) set(status?.available === true);
  } catch (e) {
    // An older box answers "unknown rpc channel": not available, and nothing to say.
    if (!String((e as Error)?.message ?? e).includes("unknown rpc channel")) console.warn("[voice] couldn't ask the box whether voice is available:", e);
    if (mine === asked) set(false);
  }
}

export const useVoiceAvailable = (): boolean =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => available,
    () => false,
  );
