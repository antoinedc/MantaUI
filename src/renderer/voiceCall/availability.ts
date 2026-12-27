// Whether Talk is drawn: the box says voice is available (`voice:status`) AND this is a Mac (spec §5.1). Anything else (voice off, no key, an older box that doesn't know the channel, a box that
// can't be reached) draws nothing.

import { useSyncExternalStore } from "react";
import { IS_MAC } from "../platform";
import { VOICE_TEXT, type VoiceLanguage, type VoiceText } from "./text";

let available = false;
let asked = 0;
// Kept when the box can't be asked: the words about a dropped connection stay in the language he was using.
let language: VoiceLanguage = "en";
const listeners = new Set<() => void>();
const set = (next: boolean, spoken: VoiceLanguage = language) => {
  if (next === available && spoken === language) return;
  available = next;
  language = spoken;
  for (const l of listeners) l();
};

/** Ask the box again (app start, a new transport, a reconnect). The newest answer wins. */
export async function refreshVoiceStatus(): Promise<void> {
  const mine = ++asked;
  const mac = IS_MAC;
  if (!mac || typeof window.api?.voiceStatus !== "function") return set(false);
  try {
    const status = await window.api.voiceStatus();
    if (mine === asked) set(status?.available === true, status?.language === "fr" ? "fr" : "en");
  } catch (e) {
    // An older box answers "unknown rpc channel": not available, and nothing to say.
    if (!String((e as Error)?.message ?? e).includes("unknown rpc channel")) console.warn("[voice] couldn't ask the box whether voice is available:", e);
    if (mine === asked) set(false);
  }
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const voiceLanguage = (): VoiceLanguage => language;
export const voiceText = (): VoiceText => VOICE_TEXT[language];
export const useVoiceLanguage = (): VoiceLanguage => useSyncExternalStore(subscribe, voiceLanguage, voiceLanguage);

export const useVoiceAvailable = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => available,
    () => false,
  );
