// Test helpers for topics. jsdom has no popover API: installPopoverShim models showPopover / hidePopover, the :popover-open state and the `toggle` event a close fires
// (what a ⋯ → Move to topic… menu relies on), and whether the browser has CSS anchor positioning (`CSS.supports`); it returns the restore.
// pickTopic selects a topic the way the All topics panel does (the status bar that used to do it is gone, work modes P1): through the selection the chat registered.

import { act } from "react";
import { selectTopic } from "./topicsStore";

export function installPopoverShim(anchorPositioning: () => boolean = () => true): () => void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const open = new WeakSet<HTMLElement>();
  proto.showPopover = function (this: HTMLElement) {
    open.add(this);
  };
  proto.hidePopover = function (this: HTMLElement) {
    if (!open.delete(this)) return;
    this.dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" }));
  };
  const orig = HTMLElement.prototype.matches;
  HTMLElement.prototype.matches = function (this: HTMLElement, sel: string) {
    return sel === ":popover-open" ? open.has(this) : orig.call(this, sel);
  };
  (globalThis as { CSS?: unknown }).CSS ??= {};
  (CSS as unknown as { supports: () => boolean }).supports = anchorPositioning;
  return () => {
    HTMLElement.prototype.matches = orig;
  };
}

/** Focus a topic (or, with null, leave the focus) of a chat, as the All topics panel does. */
export async function pickTopic(sessionId: string, topicId: string | null): Promise<void> {
  await act(async () => selectTopic(sessionId, topicId));
}
