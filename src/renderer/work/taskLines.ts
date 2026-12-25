// The words of a status line in the conversation (UI build plan row 15, mockup r9 `.st`): one sentence per task, led by the state's logo. Pure; the state words are the existing cards'
// (`NEEDS_DECISION_LABEL`, the "done / failed / stopped" of a finished result), never a second vocabulary.

import { NEEDS_DECISION_LABEL } from "../backgroundRun";
import type { LogoState } from "./StatusLogo";
import { RUN_RECOVERY } from "./recoveryState";
import type { RunRecovery } from "../jobProgress";

export type LinePhase = "starting" | "running" | "paused" | "settling" | "uncertain" | "not-started" | "ended";

export type LineState = {
  phase: LinePhase;
  /** A finished result's own state ("completed", "failed", "stopped"). */
  state?: string;
  /** The task ended while its model state was "blocked": it needs the person's decision. */
  endedBlocked?: boolean;
  /** Open questions the task is waiting on. */
  questions?: number;
};

export type LineWords = { tone: LogoState; words: string };

export function lineWords(s: LineState, recovery?: RunRecovery): LineWords {
  if (recovery) return { tone: RUN_RECOVERY[recovery].logo, words: RUN_RECOVERY[recovery].words.toLowerCase() };
  const questions = s.questions ?? 0;
  const asking = questions > 0 ? ` · ${questions} ${questions === 1 ? "question" : "questions"} waiting` : "";
  switch (s.phase) {
    case "starting":
      return { tone: "run", words: "starting" };
    case "running":
      // a task waiting on the person is theirs to act on: the logo is the "needs you" one
      return questions > 0 ? { tone: "you", words: `running${asking}` } : { tone: "run", words: "running" };
    case "paused":
      return { tone: "idle", words: `paused${asking}` };
    case "settling":
      return { tone: "run", words: "wrapping up" };
    case "uncertain":
      return { tone: "wait", words: "couldn’t confirm it started" };
    case "not-started":
      return { tone: "bad", words: "failed to start" };
    case "ended":
      if (s.endedBlocked) return { tone: "you", words: NEEDS_DECISION_LABEL.toLowerCase() };
      if (s.state === "completed" || s.state === "done") return { tone: "ok", words: "done" };
      if (s.state === "failed") return { tone: "bad", words: "failed" };
      if (s.state === "stopped") return { tone: "idle", words: "stopped" };
      return { tone: "idle", words: s.state || "finished" };
  }
}

/** "Fix the table · running" — the pill's sentence. */
export const lineSentence = (title: string, w: LineWords): string => `${title} · ${w.words}`;

/** "dev · Sonnet 5.5": who ran it, on what; the parts the box did not send are left out. */
export const whoRanIt = (agentName: string | null | undefined, model: string | null | undefined): string => [agentName, model].filter(Boolean).join(" · ");
