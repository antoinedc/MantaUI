export type WorkWait = { kind: "plan" | "budget" | "slots" | "other"; provider?: string; count: number; until?: number; reason?: string };
export type SentenceFacts = {
  running: number;
  queued: number;
  launchable?: number;
  finishedSinceLook: number;
  needs: number;
  ready: number;
  failedOpen: number;
  waits: WorkWait[];
  nextUp: { itemId: string; number: number; title: string } | null;
};
export function defaultTimeFormat(ms: number, locale?: string | string[]): string;
export function statusSentence(facts: SentenceFacts, fmt?: (ms: number) => string): string;
