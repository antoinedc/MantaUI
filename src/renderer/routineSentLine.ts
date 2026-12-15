// The one status line under a routine's report (routines as jobs of the project chat, spec §6.3): what became of the report after it
// went to a chat — by the run's findings card or by the person's composer. Pure; the box keeps `sent` current.

import type { RoutineRun, SentEntry } from "../shared/routines";

export interface SentLineView {
  text: string;
  /** The chat could not be reached: drawn as a problem. */
  failed: boolean;
  /** Where clicking the line goes (the newest message the run put in a chat); absent for "nothing was sent". */
  target: { sessionId: string; messageId: string } | null;
}

const list = (names: string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/** "@dev", "@dev and @reviewer", or "a background task" for work no agent took. */
export function handedTo(next: SentEntry["next"]): string {
  const agents = [...new Set(next.filter((n) => n.agent).map((n) => `@${n.agent}`))];
  const plain = next.filter((n) => !n.agent).length;
  const rest = plain === 0 ? [] : [plain === 1 ? "a background task" : `${plain} background tasks`];
  return list([...agents, ...rest]);
}

export function sentLine(run: Pick<RoutineRun, "sent" | "alreadyOpen">): SentLineView | null {
  const sent = run.sent ?? [];
  const last = sent[sent.length - 1];
  if (!last) return run.alreadyOpen ? { text: "Already sent · still open", failed: false, target: null } : null;
  const target = { sessionId: last.sessionId, messageId: last.messageId };
  const earlier = sent.length > 1 ? ` · ${sent.length - 1} earlier` : "";
  if (last.delivery === "abandoned") return { text: `Couldn't reach the ${last.chatName} chat${earlier}`, failed: true, target };
  const to = `Sent to the ${last.chatName} chat`;
  const what = last.delivery === "pending" ? "on its way" : last.next.length > 0 ? `Manta handed it to ${handedTo(last.next)}` : last.replied ? "Manta replied" : "waiting for Manta";
  return { text: `${to} · ${what}${earlier}`, failed: false, target };
}
