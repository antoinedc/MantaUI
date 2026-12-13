// Test (and demo) builders for the §4 wire shapes of background receipts. Every fixture is a complete `Receipt` exactly as the box sends
// it (docs/specs/consolidated-work/2026-12-13-fix-design-background.md §4); override what the case is about.

import type { BackgroundListResult, Receipt } from "../../shared/backgroundTypes";

export const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

export const receipt = (id: string, over: Partial<Receipt> = {}): Receipt => ({
  id,
  at: T0,
  origin: "schedule",
  topicId: null,
  project: null,
  messageId: null,
  state: "posted",
  reason: null,
  leaderId: null,
  ...over,
});

/** The spec's own example: a scheduled check cancelled before it ran — no message, no leader. */
export const cancelledCheck = (id = "rc_cancelled", over: Partial<Receipt> = {}): Receipt =>
  receipt(id, { state: "cancelled", reason: "schedule-cancelled", messageId: null, leaderId: null, ...over });

export const postedCheck = (id: string, messageId: string, over: Partial<Receipt> = {}): Receipt => receipt(id, { state: "posted", messageId, ...over });

export const foldedCheck = (id: string, leader: Receipt, over: Partial<Receipt> = {}): Receipt =>
  receipt(id, { state: "folded", reason: "same-check", messageId: leader.messageId, leaderId: leader.id, ...over });

export const failedDelivery = (id: string, over: Partial<Receipt> = {}): Receipt => receipt(id, { origin: "webhook", state: "failed", reason: "not-sent", ...over });

export const waitingCheck = (id: string, over: Partial<Receipt> = {}): Receipt => receipt(id, { state: "waiting", reason: "busy", ...over });

/** One page of a list answer. */
export const page = (items: Receipt[], over: Partial<Extract<BackgroundListResult, { ok: true }>> = {}): Extract<BackgroundListResult, { ok: true }> => ({
  ok: true,
  items,
  next: null,
  failed: items.filter((r) => r.state === "failed").length,
  ...over,
});
