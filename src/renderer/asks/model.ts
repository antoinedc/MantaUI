// The list of asks as the screen shows it (docs/screens/asks): the groups, the words, and the one rule that is the screen's own to keep.
import type { AskLine, AskState } from "../../shared/askTypes";
import type { LogoState } from "../work/StatusLogo";

export const STATE_WORDS: Record<AskState, string> = { needs: "Needs you", stopped: "Didn’t finish", running: "Running", still: "Not moving", done: "Done", earlier: "Done" };
export const STATE_MARK: Record<AskState, LogoState> = { needs: "you", stopped: "bad", running: "run", still: "wait", done: "ok", earlier: "idle" };

const GROUPS: Array<{ state: AskState; heading: string; count: string }> = [
  { state: "needs", heading: "Needs you", count: "needs you" },
  { state: "stopped", heading: "Didn’t finish", count: "didn’t finish" },
  { state: "running", heading: "Running", count: "running" },
  { state: "still", heading: "Not moving", count: "not moving" },
  { state: "done", heading: "Done since you last looked", count: "done" },
];

/** A line shown as done during this visit stays where it was, although the box now says it has been seen. */
export const holdDone = (asks: AskLine[], shownDone: ReadonlySet<string>): AskLine[] =>
  asks.map((a) => (a.state === "earlier" && shownDone.has(a.id) ? { ...a, state: "done" as const } : a));

export function groupAsks(asks: AskLine[]) {
  return {
    groups: GROUPS.map((g) => ({ ...g, lines: asks.filter((a) => a.state === g.state) })).filter((g) => g.lines.length > 0),
    earlier: asks.filter((a) => a.state === "earlier"),
  };
}

/** The text box's words for a line's conversation. */
export function linePlaceholder(a: Pick<AskLine, "state" | "question">): string {
  if (a.question) return "Answer in your own words…";
  if (a.state === "done" || a.state === "earlier") return "Write here to pick this up again…";
  return "Reply, or say what to change…";
}
