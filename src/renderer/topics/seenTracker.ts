// "Seen" (contract §2 topics:seen): the box keeps when the founder last looked at the project chat, so "Since you were here" and
// "Older" are right. Two moments tell it: the project chat stops being the visible pane (`reportLeft`, `at` = the newest message
// time it showed) and an outcome card is ≥ 50 % on screen (`noteOutcomeVisible`, batched to at most one call every 2 s).
//
// A call that fails is not a user action — nothing is lost by it (the next one carries a later `at`) — but it is not hidden: it is in the log.

import { ship } from "../log";

export const SEEN_BATCH_MS = 2000;

type Target = { sessionId: string; newestAt: () => number };

let target: Target | null = null;
let pendingOutcomes = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

async function send(t: Target, at: number, outcomeTopicIds: string[]): Promise<void> {
  // nothing was shown and no outcome was seen: there is nothing to tell the box
  if (!(at > 0) && outcomeTopicIds.length === 0) return;
  try {
    const call = (window.api as Partial<typeof window.api> | undefined)?.topicsSeen;
    if (!call) return;
    await call({ sessionId: t.sessionId, at, ...(outcomeTopicIds.length ? { outcomeTopicIds } : {}) });
  } catch (e) {
    ship("warn", "topics seen failed", { sessionId: t.sessionId, error: String((e as Error)?.message ?? e) });
  }
}

/** The visible project chat: outcome cards that scroll into view report to it. Returns the way to stop (leaving it). */
export function setSeenTarget(next: Target | null): void {
  target = next;
}

export function noteOutcomeVisible(topicId: string): void {
  if (!target) return;
  pendingOutcomes.add(topicId);
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    const t = target;
    const ids = [...pendingOutcomes];
    pendingOutcomes = new Set();
    if (t && ids.length) void send(t, t.newestAt(), ids);
  }, SEEN_BATCH_MS);
}

/** The project chat stopped being the visible pane: tell the box what it showed up to (and flush any outcome that was waiting). */
export async function reportLeft(t: Target): Promise<void> {
  const ids = [...pendingOutcomes];
  pendingOutcomes = new Set();
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  await send(t, t.newestAt(), ids);
}

/** Test seam. */
export function resetSeenTracker(): void {
  target = null;
  pendingOutcomes = new Set();
  if (timer) clearTimeout(timer);
  timer = null;
}
