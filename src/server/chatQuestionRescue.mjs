// Two safety nets for a question a session asked with the `question` tool (spec 2026-12-17-unattended-work-reliability §4.D2 and §4.D3), beside the
// capture itself (chatQuestionCapture.mjs). Every outside read is injected.
//
//  - the capture sweep: a pending question form the box never captured (its `form.created` was dropped, or the event stream was down) is captured by the
//    next sweep once it has been pending for a minute (it looks in each running session, one read per session);
//  - the aborted-question keeper: a question the box could NOT capture stays a pending form, shown by Needs you only while its turn lives. When the turn
//    dies (opencode cancels the form and fails the question tool call as aborted) the question is still the user's: it is stored from the form the box
//    already received.

const HOUR = 60 * 60_000;
/** A failing read of a session's forms repeats for every session on every sweep while opencode is down. */
const WARN_EVERY_MS = 10 * 60_000;
/** What opencode says when the USER dismissed the question (its tool call fails the same way as for an abort, with this message). */
const USER_DISMISSED = /user dismissed/i;

/**
 * @param {object} deps
 * @param {(form: object) => Promise<boolean>} deps.keep  stores the question from the form (`captureChatQuestion.keepAborted`)
 * @param {() => number} [deps.now]
 * @param {number} [deps.ttlMs]  how long an uncaptured form is remembered
 * @param {number} [deps.max]    how many are remembered at most (the oldest go first)
 * @param {{ warn?: Function }} [deps.log]
 */
export function createAbortedQuestionKeeper({ keep, now = () => Date.now(), ttlMs = 24 * HOUR, max = 100, log = console }) {
  const held = new Map(); // `${sessionID}/${tool call id}` → { form, at }
  const keyOf = (sessionID, callID) => `${sessionID}/${callID}`;
  return {
    /** The box could not capture this form: it stays pending and the box remembers it. */
    noteUncaptured(form) {
      const callID = form?.metadata?.tool?.id;
      if (!form?.sessionID || !callID) return;
      const t = now();
      for (const [k, v] of held) if (t - v.at > ttlMs) held.delete(k);
      held.set(keyOf(form.sessionID, callID), { form, at: t });
      while (held.size > max) held.delete(held.keys().next().value);
    },
    /** A raw event of the stream. Returns early for everything but the two events that matter, and when nothing is held. */
    observe(raw) {
      if (held.size === 0) return;
      const d = raw?.data;
      if (raw?.type === "form.replied") {
        for (const [k, v] of held) if (v.form.id === d?.id && (!d?.sessionID || v.form.sessionID === d.sessionID)) held.delete(k);
        return;
      }
      if (raw?.type !== "session.tool.failed") return;
      const key = keyOf(d?.sessionID, d?.id);
      const entry = held.get(key);
      if (!entry) return;
      held.delete(key);
      if (d?.error?.type !== "aborted" || USER_DISMISSED.test(String(d.error.message ?? ""))) return; // a dismissal is the user's own word: nothing to keep
      keep(entry.form).then(
        (kept) => {
          if (!kept) log.warn?.(`[task-questions] the question of ${entry.form.sessionID} died with its turn and could not be kept`);
        },
        (e) => log.warn?.(`[task-questions] keeping the question of ${entry.form.sessionID} after its turn died failed: ${e?.message ?? e}`),
      );
    },
  };
}

/**
 * @param {object} deps
 * @param {() => Promise<string[]>} deps.listSessionIds  the sessions with a turn running: a form that is pending holds its turn, so every pending form is in one of them
 *   (opencode's box-wide form list is scoped to one folder, so each session is asked for its own)
 * @param {(sessionID: string) => Promise<object[]>} deps.listForms  one session's pending question forms, raw
 * @param {(sessionID: string) => boolean} deps.isOwned  a session a background job or an agent trial owns: its questions are theirs, never this sweep's
 * @param {(formID: string) => Promise<boolean>} deps.isCaptured  the form already has a stored question
 * @param {(form: object) => Promise<boolean>} deps.capture
 * @param {() => number} [deps.now]
 * @param {number} [deps.graceMs]  how long a form must have been pending before the sweep takes it
 * @param {number} [deps.declinedMs]  how long before a form the box declined to capture (a 4th open question, a form that forbids typing) is looked at again
 * @param {{ warn?: Function, info?: Function }} [deps.log]
 */
export function createMissedQuestionSweep({ listSessionIds, listForms, isOwned, isCaptured, capture, now = () => Date.now(), graceMs = 60_000, declinedMs = 5 * 60_000, log = console }) {
  const firstSeen = new Map(); // form id → when this sweep first saw it uncaptured
  const declined = new Map(); // form id → when capture last said no
  let lastWarnAt = -Infinity; // the last "couldn't read the forms" line
  return {
    async run() {
      const t = now();
      const live = new Set();
      let complete = true;
      for (const sid of await listSessionIds()) {
        if (isOwned(sid)) continue;
        let forms;
        try {
          forms = await listForms(sid);
        } catch (e) {
          complete = false; // what this session holds is unknown: nothing about it is forgotten
          if (now() - lastWarnAt >= WARN_EVERY_MS) {
            lastWarnAt = now();
            log.warn?.(`[task-questions] the capture sweep couldn't read the forms of ${sid}: ${e?.message ?? e}`);
          }
          continue;
        }
        for (const form of forms) {
          if (!form?.id || !form.sessionID) continue;
          live.add(form.id);
          if (await isCaptured(form.id)) continue;
          if (!firstSeen.has(form.id)) firstSeen.set(form.id, t);
          if (t - firstSeen.get(form.id) < graceMs) continue;
          if (declined.has(form.id) && t - declined.get(form.id) < declinedMs) continue;
          let captured = false;
          try {
            captured = await capture(form);
          } catch (e) {
            log.warn?.(`[task-questions] the capture sweep couldn't take ${form.id}: ${e?.message ?? e}`);
          }
          if (captured) {
            log.info?.(`[supervise] capture-sweep form=${form.id}`);
            firstSeen.delete(form.id);
          } else declined.set(form.id, t);
        }
      }
      if (complete) for (const m of [firstSeen, declined]) for (const id of m.keys()) if (!live.has(id)) m.delete(id);
    },
  };
}
