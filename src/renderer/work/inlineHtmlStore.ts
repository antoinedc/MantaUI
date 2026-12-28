// Which inline HTML is open over the main section (HTML artifacts step 2): one viewer for the whole app, drawn by `InlineHtmlPanel` (App mounts it once). It is opened from the ⤢ of an inline card (a chat snippet, a report's
// page) and from nothing else; there is no address to type. Closing it returns to the chat or the report it came from.
//
// Also the memory of the cards themselves: a card that scrolls out of a virtualised transcript is unmounted, so what the person did to it (Show all) and what it last measured (and the size it first started at) are kept here, in memory, by address, and
// it comes back as it was (no jump back to its starting size, no fold). Nothing here is stored anywhere.

import { useSyncExternalStore } from "react";

export type OpenInline = { src: string; title: string; meta?: string };

let open: OpenInline | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Show this inline HTML over the main section. Opening another replaces it. */
export function openInlineHtml(what: OpenInline): void {
  open = what;
  emit();
}

export function closeInlineHtml(): void {
  if (open == null) return;
  open = null;
  emit();
}

export const useOpenInline = (): OpenInline | null => useSyncExternalStore(subscribe, () => open, () => null);

const shownAll = new Map<string, boolean>();
const measured = new Map<string, number>();
const started = new Map<string, number>();
export const rememberedShowAll = (src: string): boolean => shownAll.get(src) === true;
export const rememberShowAll = (src: string, on: boolean): void => void shownAll.set(src, on);
export const rememberedHeight = (src: string): number | null => measured.get(src) ?? null;
export const rememberHeight = (src: string, height: number): void => void measured.set(src, height);
/** The height the frame was drawn at before the page first said its own: a card that comes back tells its frame, so a box sized by the viewport keeps that size (`framedHtml.mjs`). */
export const rememberedStart = (src: string): number | null => started.get(src) ?? null;
export const rememberStart = (src: string, height: number): void => void started.set(src, height);
/** Forget what the cards remember (tests). */
export function resetInlineHtml(): void {
  shownAll.clear();
  measured.clear();
  started.clear();
  open = null;
  emit();
}
