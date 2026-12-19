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
  // jsdom's selector engine throws on `:popover-open`, which the chat's Esc handler asks `closest` about
  const origClosest = Element.prototype.closest;
  Element.prototype.closest = function (this: Element, sel: string) {
    if (!sel.includes(":popover-open")) return origClosest.call(this, sel);
    const rest = sel.split(",").map((p) => p.trim()).filter((p) => !p.includes(":popover-open")).join(", ");
    for (let el: Element | null = this; el; el = el.parentElement) {
      if (el.hasAttribute("popover") && open.has(el as HTMLElement)) return el;
      if (rest && el.matches(rest)) return el;
    }
    return null;
  };
  (globalThis as { CSS?: unknown }).CSS ??= {};
  (CSS as unknown as { supports: () => boolean }).supports = anchorPositioning;
  return () => {
    Element.prototype.closest = origClosest;
    HTMLElement.prototype.matches = orig;
  };
}

/** Focus a topic (or, with null, leave the focus) of a chat, as the All topics panel does. */
export async function pickTopic(sessionId: string, topicId: string | null): Promise<void> {
  await act(async () => selectTopic(sessionId, topicId));
}
