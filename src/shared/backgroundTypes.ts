// src/shared/backgroundTypes.ts — the wire shapes of the `background:*` channels and the `background.changed` hint, copied from
// docs/specs/consolidated-work/2026-12-13-fix-design-background.md §4 (the client contract). The spec is the source; the box and the
// iOS client are written against the same text, so change this file only with it.
//
// A receipt is the box's record of one automated input to a chat (a scheduled check, a webhook, a peer message, a job result…). It says
// where the input came from and what happened to it; it is never a human message.

export type ReceiptOrigin = "schedule" | "routine" | "peer" | "webhook" | "plugin" | "tracker" | "job";

export type ReceiptState = "waiting" | "sending" | "posted" | "folded" | "cancelled" | "failed";

export type ReceiptReason = null | "busy" | "retry" | "same-check" | "schedule-cancelled" | "target-gone" | "not-sent" | "unconfirmed";

export type Receipt = {
  id: string;
  /** UTC ms. */
  at: number;
  origin: ReceiptOrigin;
  topicId: string | null;
  project: string | null;
  /** The transcript message that carries the input. Set only once the box has confirmed it reached the transcript; folded members share their leader's. */
  messageId: string | null;
  state: ReceiptState;
  reason: ReceiptReason;
  /** The receipt a folded member follows. */
  leaderId: string | null;
};

export type BackgroundErrorCode = "INVALID" | "NOT_FOUND" | "UNAVAILABLE";

/** `background:list` `{ sessionId: string | null, before?: string }`. A null session is the paired box's orphan failures (no reachable chat). */
export type BackgroundListInput = { sessionId: string | null; before?: string };
export type BackgroundListResult =
  | { ok: true; items: Receipt[]; next: string | null; failed: number }
  | { ok: false; code: BackgroundErrorCode };

/** `background:detail` `{ sessionId: string | null, id: string }` → the full original text as plain, inert text. */
export type BackgroundDetailInput = { sessionId: string | null; id: string };
export type BackgroundDetailResult = { ok: true; text: string } | { ok: false; code: BackgroundErrorCode };

/** What the client methods resolve: the wire result, or `UNSUPPORTED` when the box predates the channel (the chat then draws as before). */
export type BackgroundUnsupported = { ok: false; code: "UNSUPPORTED" };
export type BackgroundListAnswer = BackgroundListResult | BackgroundUnsupported;
export type BackgroundDetailAnswer = BackgroundDetailResult | BackgroundUnsupported;

/** `/events` hint `{ kind: "background.changed", payload }`, published after a commit. No body: re-read the scope it names. */
export type BackgroundChangedPayload = { sessionId: string | null };
