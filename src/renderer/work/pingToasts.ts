// The three pings as in-app toasts (UI build plan row 24 and 25, P9; round 9 §3, mockup `#notify`). The box's router (src/server/work/pings.mjs) sends exactly three kinds: a decision that needs
// you, an artifact you asked for, a failure nobody picked up. When the app is open on another screen a toast replaces the OS banner; when the window is in the background the OS banner is shown, as
// before. Neither is shown while the project the ping is about is on screen (the box applies the same rule from the presence beacon; this is the window's own, immediate half).
//
// Pure rules and the small store the region (WmToasts) draws. The deep link a toast or a banner leads to is `pingLink.ts`.

import { useSyncExternalStore } from "react";
import type { DesktopNotifyPayload, PingTarget } from "../../shared/types";
import { MAX_TOASTS } from "../Toast";

/** The three kinds of ping. Any other directive (the `notify` tool's) is not a ping and keeps today's handling. */
export type PingKind = "decision" | "artifact" | "failure";
export const PING_KINDS: readonly PingKind[] = ["decision", "artifact", "failure"];

/** Artifact and failure toasts close after this long; a decision's stays until it is closed. */
export const PING_TOAST_TTL_MS = 8000;

export type PingToast = {
  id: string;
  kind: PingKind;
  title: string;
  body: string;
  /** The one action's label. It leads where the ping leads: the Home card, the artifact or the task. */
  action: string;
  target: PingTarget | null;
  project: string | null;
  /** null: stays until closed. */
  ttl: number | null;
};

export const isPing = (p: Pick<DesktopNotifyPayload, "kind">): boolean => (PING_KINDS as readonly string[]).includes(p.kind);

const ACTION: Record<PingKind, string> = { decision: "Answer", artifact: "Open", failure: "Open" };

/** The toast a ping directive is; null for a directive that is not one of the three. */
export function pingToastOf(p: DesktopNotifyPayload): PingToast | null {
  if (!isPing(p)) return null;
  const kind = p.kind as PingKind;
  return { id: p.tag || `${kind}-${p.title}`, kind, title: p.title, body: p.body, action: ACTION[kind], target: p.target ?? null, project: p.project ?? null, ttl: kind === "decision" ? null : PING_TOAST_TTL_MS };
}

/** Nothing is shown while the window is in front and shows the very project the ping is about (a ping of no project is never suppressed). */
export const suppressedByProject = (p: Pick<DesktopNotifyPayload, "project">, shown: string | null, windowFocused: boolean): boolean => windowFocused && shown != null && p.project != null && p.project === shown;

/** What the toast says to a screen reader: its words, then "Actions available" (the guide's wording) since it carries one. */
export const announcement = (t: PingToast): string => `${t.title}. ${t.body} Actions available`;

// ---- the store

let toasts: PingToast[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Show a toast, newest first. One with the same id (the same ping again) is replaced; more than three drop the oldest (the card, row and task stay where they are). */
export function pushPingToast(t: PingToast): void {
  toasts = [t, ...toasts.filter((x) => x.id !== t.id)].slice(0, MAX_TOASTS);
  emit();
}

export function dismissPingToast(id: string): void {
  if (!toasts.some((t) => t.id === id)) return;
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export const usePingToasts = (): PingToast[] => useSyncExternalStore(subscribe, () => toasts, () => toasts);

/** The toasts now, outside React (the region reads them through the hook). */
export const currentPingToasts = (): PingToast[] => toasts;

/** Test hook. */
export function resetPingToasts(): void {
  toasts = [];
  emit();
}
