// Which reply delivers an artifact (UI build plan row 15 and §1.1 S4). The box lists a project's artifacts (`artifacts:all {projects:[slug]}`); none says which message announced it (S4, the
// exact match, is not built). Matched here by time, and only on what the two sides record: the artifact's `createdAt` and the reply's own times. The conversation is the project's (the card is
// drawn only where the project is known), because an artifact row carries no session.
//
// The delivering reply is the EARLIEST reply with text that either was running when the artifact was made (Manta made it itself) or began shortly after (a task made it, and its result
// reached the conversation next): within `LAG_MS`. An artifact with no such reply is not drawn in the conversation: it is still in Ready and in the Artifacts list. Pure, no React.

import type { OpencodeMessage } from "../../shared/types";
import type { ArtifactRow } from "../../shared/workTypes";

/** How long after an artifact was made its delivering reply may begin. */
export const LAG_MS = 10 * 60_000;
/** The box's clock and the machine's differ by this much at most. */
export const SKEW_MS = 5_000;

export type ArtifactsByMessage = ReadonlyMap<string, readonly ArtifactRow[]>;
export const NO_ARTIFACTS: ArtifactsByMessage = new Map();

type Reply = { id: string; from: number; to: number };

/** The replies that can announce something: an assistant message with words of its own. */
function replies(messages: readonly OpencodeMessage[]): Reply[] {
  const out: Reply[] = [];
  for (const m of messages) {
    if (m.info.role !== "assistant") continue;
    if (!m.parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.trim() !== "")) continue;
    const from = m.info.time?.created;
    if (typeof from !== "number") continue;
    const done = (m.info.time as { completed?: number } | undefined)?.completed;
    out.push({ id: m.info.id, from, to: typeof done === "number" ? done : from });
  }
  return out.sort((a, b) => a.from - b.from);
}

/** Artifact rows by the id of the message that delivers each, oldest artifact first within a message. */
export function matchArtifacts(messages: readonly OpencodeMessage[], rows: readonly ArtifactRow[]): ArtifactsByMessage {
  if (rows.length === 0 || messages.length === 0) return NO_ARTIFACTS;
  const list = replies(messages);
  if (list.length === 0) return NO_ARTIFACTS;
  const out = new Map<string, ArtifactRow[]>();
  for (const row of [...rows].sort((a, b) => a.createdAt - b.createdAt)) {
    const at = row.createdAt;
    const hit = list.find((r) => (r.from <= at && at <= r.to + SKEW_MS) || (r.from >= at - SKEW_MS && r.from <= at + LAG_MS));
    if (!hit) continue;
    const cur = out.get(hit.id);
    if (cur) cur.push(row);
    else out.set(hit.id, [row]);
  }
  return out;
}

const sameRow = (a: ArtifactRow, b: ArtifactRow): boolean => a.id === b.id && a.title === b.title && a.seenAt === b.seenAt && a.dismissedAt === b.dismissedAt && a.ready === b.ready && a.action === b.action && a.url === b.url && a.expiresAt === b.expiresAt;

/** Reuse the previous lists wherever their rows are unchanged, and `prev` itself when nothing moved. */
export function stabilizeArtifacts(prev: ArtifactsByMessage | null, next: ArtifactsByMessage): ArtifactsByMessage {
  if (!prev) return next;
  let changed = prev.size !== next.size;
  const out = new Map<string, readonly ArtifactRow[]>();
  for (const [id, rows] of next) {
    const old = prev.get(id);
    if (old && old.length === rows.length && old.every((r, i) => sameRow(r, rows[i]))) out.set(id, old);
    else {
      changed = true;
      out.set(id, rows);
    }
  }
  return changed ? out : prev;
}
