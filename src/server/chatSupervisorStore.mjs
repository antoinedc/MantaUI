// chatSupervisorStore.mjs — the chat supervisor's small durable file (unattended-work spec step 5, review round 1).
//
// What must survive a manta-server restart or a crash:
//   - the user's Stops: `stops[sessionId] = when`. A restart must never read the interrupted end the Stop left in opencode's store as a crash;
//   - per chat, what the budgets and the once-per-incident report need: `chats[sessionId] = { wakes: [times], budgetReportedAt?, incident?: { endAt, wakes, escalated } }`.
//
// One JSON file, written atomically (jsonStore.writeJsonAtomic), loaded once at start. `load` never throws (a missing or unreadable file is an
// empty state); `save` rejects when the write fails and the caller says so.

import { statePath } from "../shared/paths.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

export const emptySupervisorState = () => ({ stops: {}, chats: {} });

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const finite = (n) => Number.isFinite(n);

/** The state a file holds, reduced to the shape the supervisor reads: anything malformed is dropped, never trusted. */
export function sanitizeSupervisorState(raw) {
  const out = emptySupervisorState();
  if (!isObj(raw)) return out;
  if (isObj(raw.stops)) for (const [sid, at] of Object.entries(raw.stops)) if (finite(at)) out.stops[sid] = at;
  if (isObj(raw.chats)) {
    for (const [sid, c] of Object.entries(raw.chats)) {
      if (!isObj(c)) continue;
      const entry = { wakes: Array.isArray(c.wakes) ? c.wakes.filter(finite) : [] };
      if (finite(c.budgetReportedAt)) entry.budgetReportedAt = c.budgetReportedAt;
      if (isObj(c.incident) && finite(c.incident.endAt) && finite(c.incident.wakes)) entry.incident = { endAt: c.incident.endAt, wakes: c.incident.wakes, escalated: c.incident.escalated === true };
      out.chats[sid] = entry;
    }
  }
  return out;
}

/** @param {{ path?: string }} [opts] */
export function createSupervisorStore({ path = statePath("chat-supervisor.json") } = {}) {
  return {
    load: () => sanitizeSupervisorState(readJsonSync(path, null)),
    save: async (state) => writeJsonAtomic(path, JSON.stringify(state)),
  };
}
