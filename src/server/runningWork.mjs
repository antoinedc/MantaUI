// What the lead is told, at the start of each of its turns in a project chat, about the work already going in that project (launch
// visibility, 2026-12-08): the agents running there now or whose launch isn't confirmed yet, and launches Manta found never started. Without
// it a chat could not see what another chat (or its own earlier turn) had started, and started the same work again. Pure: the engine
// (agents.mjs `runningWork`) reads the facts and this renders them, bounded.

export const RUNNING_WORK_MAX_LINES = 10;
const TITLE_MAX = 80;

const clip = (s, n = TITLE_MAX) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * How long ago a task started, in COARSE steps. The block rides in the system prompt, and a changed system prompt makes the provider re-read the
 * whole conversation uncached: a minute-by-minute "7 min ago" would change it at every reply, so the words only move at the step boundaries.
 */
export function startedWords(ms) {
  const m = ms / 60_000;
  if (m < 15) return "started less than 15 min ago";
  if (m < 60) return "started 15–60 min ago";
  if (m < 180) return "started 1–3 h ago";
  if (m < 720) return "started 3–12 h ago";
  return "started over 12 h ago";
}

/**
 * @param {{ running: { agent: string|null, title: string, startedAt: number, confirmed: boolean, fromThisChat: boolean, chat?: string|null }[],
 *           notStarted: { agent: string|null, title: string|null, operationId: string }[], now: number }} facts
 * @returns {string} the block, or "" when there is nothing to say
 */
export function renderRunningWork({ running = [], notStarted = [], now }) {
  if (!running.length && !notStarted.length) return "";
  const lines = [];
  for (const j of [...running].sort((a, b) => b.startedAt - a.startedAt)) {
    const where = j.fromThisChat ? "from this chat" : j.chat ? `from the chat "${clip(j.chat, 40)}"` : "from another chat";
    lines.push(`- ${j.agent || "a background task"} · "${clip(j.title)}" · ${startedWords(now - j.startedAt)} · ${where}${j.confirmed ? "" : " · launch not confirmed yet"}`);
  }
  for (const n of notStarted) lines.push(`- NOT STARTED: ${n.agent || "a background task"} · "${clip(n.title)}" · Manta checked and it never started; retry it with resumeOperationId ${n.operationId}`);
  const shown = lines.slice(0, RUNNING_WORK_MAX_LINES);
  const more = lines.length - shown.length;
  return [
    "Work already going in this project (read from Manta's records at the start of this turn). Before you hand off, check it: don't start the same work again. A launch marked \"not confirmed yet\" is being checked by Manta, so wait for it rather than starting it again.",
    ...shown,
    ...(more > 0 ? [`- …and ${more} more`] : []),
  ].join("\n");
}
