// The work-modes switch (UI build plan §3, decision 1). There is NO control for it: it is a config key on the desktop (`ui.workModes` in the local config.json,
// read once at boot by main.tsx) and `?ui=wm` in the web client's address. Asking is not enough: it turns on only when the box also advertises `work-reads-1`
// (backend capability S1), so a newer desktop on an older box keeps the old shell instead of showing screens whose reads answer "unknown channel".
//
// On, it sets `data-ui="wm"` on <html>: that is what tokens-wm.css keys on (the approved palette, and `color-scheme` per resolved theme). Off, nothing is set,
// nothing is read from the box and nothing renders differently.

import { useEffect, useSyncExternalStore } from "react";
import { useStore } from "../store";

/** Advertised by the box when `work:*` and `artifacts:ready/all/get/seen/dismiss` are registered (src/server/boxCapabilities.mjs). */
export const WORK_READS_CAPABILITY = "work-reads-1";
/** Advertised when `needs:context` and the `contextKey` on Needs-you entries are there (W5b). The decision Context panel is not rendered without it. */
export const NEEDS_CONTEXT_CAPABILITY = "needs-context-1";

/** The desktop's `ui.workModes` flag, from the local config. Anything but `true` is off. */
export function workModesConfigFlag(config: { ui?: { workModes?: unknown } } | null | undefined): boolean {
  return config?.ui?.workModes === true;
}

/** Did the person (or whoever opened the web client) ask for the work-modes layout? Pure: the capability is a separate question. */
export function workModesAsked(search: string, configFlag: boolean): boolean {
  return configFlag || new URLSearchParams(search).get("ui") === "wm";
}

let configFlag = false;
const configListeners = new Set<() => void>();

/** Called once at boot (main.tsx) with the local config's `ui.workModes`. */
export function setWorkModesConfig(on: boolean): void {
  if (on === configFlag) return;
  configFlag = on;
  for (const l of configListeners) l();
}

const subscribeConfig = (l: () => void) => {
  configListeners.add(l);
  return () => void configListeners.delete(l);
};

/**
 * True when the work-modes layout is on: asked for AND offered by the box. While the box has not answered yet (or could not be asked) it is false:
 * the old shell shows and the new one takes over when the capability list arrives. It reads the capability slice App already keeps fresh on every
 * connection edge; with the switch off it asks nothing.
 */
export function useWorkModes(): boolean {
  const configOn = useSyncExternalStore(subscribeConfig, () => configFlag, () => false);
  const caps = useStore((s) => s.boxCapabilities);
  const asked = workModesAsked(typeof window === "undefined" ? "" : window.location.search, configOn);
  return asked && caps.loadedOnce && caps.ids.includes(WORK_READS_CAPABILITY);
}

/** Write (or take away) `data-ui="wm"`. Exported for the test; the hook below is the only caller. */
export function applyWorkModesAttribute(on: boolean, root: HTMLElement = document.documentElement): void {
  if (on) root.setAttribute("data-ui", "wm");
  else root.removeAttribute("data-ui");
}

/** Keeps `<html data-ui>` in step with the switch. Mounted once, by App. Returns the switch so the caller can pick the shell. */
export function useWorkModesAttribute(): boolean {
  const on = useWorkModes();
  useEffect(() => {
    applyWorkModesAttribute(on);
    return () => applyWorkModesAttribute(false);
  }, [on]);
  return on;
}
