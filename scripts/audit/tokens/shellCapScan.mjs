// Read-only scan of the trial's sessions in OpenCode's V2 store, for shellCapEvents.mjs (docs/reviews/2026-12-20-fix-design-shell-cap-verdict-measurement.md).
// Takes an open read-only handle (the script opens it; never run this inside manta-server). One query lists the sessions carrying a trial stamp that were
// active in the window; one indexed query per session reads its messages (`session_message_session_type_seq_idx`), so memory is the trial's
// sessions only: per tool call its input (cut short) and, for a long shell result, its text.

import { PRICES } from "./carryCore.mjs";
import { KEEP_TEXT_OVER } from "./shellCapEventsCore.mjs";
import { shellCapStampOfSession } from "./shellCapArms.mjs";

const INPUT_CHARS = 2_000;
const isShell = (name) => name === "shell" || name === "bash";

/**
 * `since` / `until` (ms): sessions last updated at or after `since` and created before `until`. Returns `{ sessions }`, each
 * `{ sid, parent, meta, arm, calls, reqs, comps }`:
 *   calls: every tool call in order, `{ seq, i, t, name, cmd, input, out, text, ranged }` (the fields eventsOfSession documents);
 *   reqs: the Anthropic model requests of a priced model `{ s, seq, t, cost, model }`; comps: the compactions `{ s, seq }`.
 * A message outside [since, until) is still read (a later call is context for an earlier result); the caller filters by `t`.
 */
export function scanTrialSessions(db, { since, until = Date.now() }) {
  const list = db.prepare(`SELECT id, parent_id, metadata FROM session_v2 WHERE time_updated >= ? AND time_created < ? AND metadata LIKE '%"shellCap"%'`).all(since, until);
  const messages = db.prepare("SELECT seq, type, time_created, data FROM session_message WHERE session_id = ? AND type IN ('assistant', 'compaction') ORDER BY seq");
  const sessions = [];
  for (const row of list) {
    const stamp = shellCapStampOfSession(row.metadata);
    if (!stamp) continue;
    const s = { sid: row.id, parent: row.parent_id ?? null, meta: row.metadata, arm: stamp.arm, calls: [], reqs: [], comps: [] };
    for (const m of messages.all(row.id)) {
      if (m.type === "compaction") {
        s.comps.push({ s: row.id, seq: m.seq });
        continue;
      }
      let d;
      try {
        d = JSON.parse(m.data);
      } catch {
        continue; // a row that is not JSON carries nothing to read
      }
      const model = d.model?.id;
      if (d.model?.providerID === "anthropic" && PRICES[model]) s.reqs.push({ s: row.id, seq: m.seq, t: d.time?.created ?? m.time_created, cost: d.cost || 0, model });
      (Array.isArray(d.content) ? d.content : []).forEach((c, i) => {
        if (c?.type !== "tool") return;
        const input = c.state?.input ?? {};
        let texts = [];
        if (Array.isArray(c.state?.content)) texts = c.state.content.filter((x) => x?.type === "text").map((x) => x.text ?? "");
        else if (typeof c.state?.output === "string") texts = [c.state.output];
        const text = texts.join("");
        s.calls.push({
          seq: m.seq, i, t: m.time_created, name: c.name,
          cmd: isShell(c.name) ? String(input.command ?? "").replace(/\s+/g, " ").trim() : "",
          input: JSON.stringify(input).slice(0, INPUT_CHARS),
          out: text.length,
          text: isShell(c.name) && text.length > KEEP_TEXT_OVER ? text : null,
          ranged: c.name === "read" && (input.offset != null || input.limit != null),
        });
      });
    }
    sessions.push(s);
  }
  return { sessions };
}
