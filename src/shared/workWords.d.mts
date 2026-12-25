export type WorkWait = { kind: "plan" | "budget" | "slots" | "other"; /** whose tasks `count` counts: one project's, or the whole box's (the box facts of `work:home`) */ scope?: "project" | "box"; provider?: string; count: number; until?: number; reason?: string };
export type SentenceFacts = {
  running: number;
  queued: number;
  launchable?: number;
  finishedSinceLook: number;
  needs: number;
  ready: number;
  failedOpen: number;
  /** Failed tasks being recovered, already counted in `running`. Absent on a box without failure recovery. */
  recovering?: number;
  waits: WorkWait[];
};
export function defaultTimeFormat(ms: number, locale?: string | string[]): string;
export function statusSentence(facts: SentenceFacts, fmt?: (ms: number) => string): string;
export function defaultClockFormat(ms: number, locale?: string | string[]): string;
export type EarlierInput = {
  since: number;
  counts: { shipped?: number; checks?: number; decisions?: number; failed?: number; failedThenPassed?: number; failedRetried?: number };
  names: { kind: string; items: Array<{ number: number | null; title: string }>; more: number } | null;
  total: number;
};
export const slotsText: (n: number) => string;
export const failedText: (n: number) => string;
export const needsText: (n: number) => string;
export function cardLine(facts: SentenceFacts, opts?: { fmt?: (ms: number) => string; lastActiveAt?: number | null }): string;
export function earlierLines(earlier: EarlierInput | null | undefined, fmt?: (ms: number) => string, opts?: { recovery?: boolean }): { line1: string; line2: string | null } | null;
export function recoveryText(recovery: { step: string; text: string; at?: number }, fmt?: (ms: number) => string): string;
export function modelLabel(
  key: string | null | undefined,
  catalogue?: Map<string, string> | Record<string, string> | Array<{ id?: string; key?: string; name: string }> | null,
): string;
export function durationText(ms: number): string;
export function isLostLogin(endReason: string | null | undefined): boolean;
export function failureReason(endReason: string | null | undefined, opts?: { durationMs?: number | null }): string | null;
