// The dot a session row shows for a window's live status (BET-414 row primitives), shared by the sidebar and the agent pages.

import type { SessionStatus } from "./SessionRow";
import type { WindowStatusUI } from "./store";

// Map a window's live status to the SessionRow dot variant + tooltip. The dot
// is the row's status signal, and the variant is REQUIRED (BET-536 C4 applies
// to the dot) — an undefined status still resolves to the bare `--tx4` dot,
// matching the rail's at-rest "Idle" state rather than disappearing.
export function dotFor(status: WindowStatusUI | undefined): { variant: SessionStatus; title?: string } {
  if (!status) return { variant: "default", title: "Idle" };
  const kind = status.attentionKind ?? "idle";
  const isBlocking =
    status.attention && (kind === "question" || kind === "permission" || kind === "blocked");
  if (isBlocking) {
    return {
      variant: "att",
      title:
        kind === "question"
          ? "Waiting on a question — click to answer"
          : kind === "blocked"
            ? "Blocked — needs a decision — click to view"
            : "Waiting on permission — click to approve or deny",
    };
  }
  if (status.attention && !status.running) {
    // A finished-but-unseen window is a SUCCESS state, so it takes the `--ok`
    // green dot. It used to take amber `--warn`, which in light mode
    // (`#6E6200`) reads as almost the same muted olive-grey as the at-rest
    // `--tx4` dot (`#8A8275`) — the two states were indistinguishable at 7px.
    return { variant: "ok", title: "Done — click to view" };
  }
  if (status.running) {
    // BET-791: the model-authored progress label (when a working turn names
    // its step) rides the same title tooltip the subagent count already uses
    // for the same "say more about a running window" reason — no new slot.
    const label = status.progressLabel?.trim() ? ` · ${status.progressLabel}` : "";
    const subs =
      status.subagents > 0
        ? ` · ${status.subagents} subagent${status.subagents === 1 ? "" : "s"}`
        : "";
    return { variant: "run", title: `Running${label}${subs}` };
  }
  return { variant: "default", title: "Idle" };
}

/** The dot of a workspace's one conversation (live feedback, phase 3; contract C3): the box decides it, the sidebar only draws it — red and pulsing while it waits on
 *  you, blue and pulsing while something runs, plain otherwise. The same dot variants every other row uses. */
export function conversationDotFor(dot: "waiting" | "running" | "idle"): { variant: SessionStatus; title: string } {
  if (dot === "waiting") return { variant: "att", title: "Waiting on you" };
  if (dot === "running") return { variant: "run", title: "Working" };
  return { variant: "default", title: "Idle" };
}
