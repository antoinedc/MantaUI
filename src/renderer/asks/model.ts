// The list of asks as the screen shows it (docs/screens/asks): the groups, the words, and the one rule that is the screen's own to keep.
import type { AskFiled, AskFinish, AskLine, AskState } from "../../shared/askTypes";
import type { OpencodeMessage } from "../../shared/types";
import { isRenderableMessage } from "../chatUtils";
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

/** What the main conversation shows about lines, where the project's list is on. */
export type MainAsks = { lines: AskLine[]; filed: AskFiled[]; finishes: AskFinish[]; open: (line: AskLine) => void };

/**
 * A user message's "Following" / "Added to" go under the last row of Manta's reply to it: the last drawn assistant row before your next
 * message. What the box posted by itself is no reply. Keyed by that row's id.
 */
export function filedByRow(messages: readonly OpencodeMessage[], drawn: ReadonlySet<string>, filed: readonly AskFiled[]): Map<string, AskFiled[]> {
  const out = new Map<string, AskFiled[]>();
  const byMessage = new Map<string, AskFiled[]>();
  for (const f of filed) byMessage.set(f.messageId, [...(byMessage.get(f.messageId) ?? []), f]);
  let waiting: AskFiled[] | undefined;
  let row: string | null = null;
  const put = () => {
    if (waiting && row) out.set(row, [...(out.get(row) ?? []), ...waiting]);
  };
  for (const m of messages) {
    if (m.info.role === "user") {
      if (!isRenderableMessage(m)) continue;
      put();
      waiting = byMessage.get(m.info.id);
      row = null;
    } else if (!m.info.background && drawn.has(m.info.id)) row = m.info.id;
  }
  put();
  return out;
}
