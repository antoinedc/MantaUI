export type Screen = {
  view: "home" | "project" | "conversation" | "page" | "other";
  /** registry slug */
  project: string | null;
  page: null | {
    id: string;
    title: string;
    current: number | null;
    /** newest 30, text ≤ 200 */
    notes: { n: number; text: string; sent: boolean }[];
    /** The version on screen, once its document has loaded; `controls`: it declares a choice or an action. */
    shown?: { id: string; controls: boolean };
  };
};

export type ViewVerdict = "done" | "changed" | "not-done" | "already" | "selected" | "needs" | "gone" | "stale" | "typing";
/** What one press on a mockup asks: a value of a declared choice, or a declared action. */
export type ViewPress = { kind: "value"; choice: string; value: string } | { kind: "action"; action: string };

export type DidCode = "not_found" | "nothing_there" | "ambiguous" | "failed";
export type CallState = "listening" | "thinking" | "speaking";
export type PendingOutcome = "sent" | "not_sent" | "needs_tap" | "failed";
export type PendingKind = "answer" | "message";
export type EndCode =
  | "off" | "no_key" | "bad_hello" | "user" | "bye" | "silence" | "limit" | "taken_over"
  | "service_refused" | "service_lost" | "box_stopping";

export type ToBox =
  | { t: "hello"; v: 1; screen: Screen }
  | { t: "screen"; screen: Screen }
  | { t: "text"; id: string; text: string }
  | { t: "mute"; on: boolean }
  | { t: "flushed"; n: number; playing: boolean }
  | { t: "played" }
  | { t: "did"; id: string; ok: true; data?: object }
  | { t: "did"; id: string; ok: false; code: DidCode; message: string }
  | { t: "dont_send"; id: string }
  | { t: "end" };

export type ToWindow =
  | { t: "ready"; callId: string }
  | { t: "state"; state: CallState }
  | { t: "heard"; id: string; text: string; final: boolean }
  | { t: "said"; id: string; text: string }
  | { t: "flush"; n: number }
  | { t: "do"; id: string; name: string; args: object }
  | { t: "pending"; id: string; title: string; text: string; ms: 4000; kind?: PendingKind }
  | { t: "pending_done"; id: string; outcome: PendingOutcome; message?: string }
  | { t: "ended"; code: EndCode; message: string };

export const VOICE_PROTOCOL: 1;
export const SAMPLE_RATE: 24000;
export const FRAME_MS: 40;
export const FRAME_BYTES: number;
export const MAX_PAYLOAD_BYTES: number;
export const TEXT_MAX: number;
export const NOTES_MAX: number;
export const NOTE_TEXT_MAX: number;
export const SHOWN_ID_MAX: number;
export const VIEW_VERDICTS: readonly ViewVerdict[];
export const HELLO_MS: number;
export const DID_MS: number;
export const SEND_NOTES_DID_MS: number;
export const PENDING_MS: 4000;
export const VIEWS: readonly Screen["view"][];
export const DID_CODES: readonly DidCode[];
export const CALL_STATES: readonly CallState[];
export const PENDING_OUTCOMES: readonly PendingOutcome[];
export const PENDING_KINDS: readonly PendingKind[];
export const END_CODES: readonly EndCode[];

/** A text frame (or its parsed object) from the window, or null when it is not a valid one. */
export function parseToBox(raw: unknown): ToBox | null;
/** A text frame (or its parsed object) from the box, or null when it is not a valid one. */
export function parseToWindow(raw: unknown): ToWindow | null;
