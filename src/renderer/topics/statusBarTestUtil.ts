// Test helpers for the status bar above the composer. jsdom has no popover API: installPopoverShim models showPopover / hidePopover, the :popover-open state and the `toggle` event a close fires
// (what the bar's list relies on), and whether the browser has CSS anchor positioning (`CSS.supports`); it returns the restore.
// pickTopic does what a person does: press the button of the topic's group, then its row in the list.

import { act } from "react";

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

/** Focus a topic through the status bar inside `root`: open the group it is in, press its row. */
export async function pickTopic(root: HTMLElement, topicId: string): Promise<void> {
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-testid="topic-status-button"]')) {
    await act(async () => button.click());
    const row = root.querySelector<HTMLButtonElement>(`[data-testid="topic-status-row"][data-topic-id="${topicId}"]`);
    if (row) {
      await act(async () => row.click());
      return;
    }
  }
  throw new Error(`no status group lists topic ${topicId}`);
}
