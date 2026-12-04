import { randomUUID } from "node:crypto";
const key = (f) => JSON.stringify([f.request.projectSlug, f.request.requestId, f.requestRevision, f.targetId, "verified"]);
export function createRequestNotifications({ journal, current, send, lookup = null, now = Date.now }) {
  const owners = new Set();
  function authorized(f) {
    const c = current(f.request), p = c?.notifyPolicy;
    return c?.enabled === true && c.requestRevision === f.requestRevision && c.targetId === f.targetId && p?.enabled === true && p.sourceVerified === true && p.requestRevision === f.requestRevision && p.targetId === f.targetId && p.condition === "verified";
  }
  function eligible(f) {
    const c = current(f.request), p = c?.notifyPolicy;
    return c?.enabled === true && c.verified === true && c.requestRevision === f.requestRevision && c.targetId === f.targetId && c.verificationEvidenceId === f.verificationEvidenceId && p?.enabled === true && p.sourceVerified === true && p.requestRevision === f.requestRevision && p.targetId === f.targetId && p.condition === "verified";
  }
  function commit(facts, { inTransaction = false } = {}) {
    // Called in the delivery extension's projection txn. Never a claim that a
    // device displayed it; one logical event is all this outbox can guarantee.
    const write = () => {
      const id = key(facts), old = journal.get("notification", id);
      if (old) return old;
      return journal.put("notification", id, { ...facts, key: id, eventId: `event_${randomUUID()}`, state: eligible(facts) ? "pending" : "suppressed", at: now() });
    };
    return inTransaction ? write() : journal.transaction(write);
  }
  function transition(event, patch) {
    // Transport/lookup can yield while opt-out durably cancels this event.
    // Compare inside the write transaction; cancellation is terminal even if
    // consent has since been re-enabled. Never restore the batch's old data.
    return journal.transaction(() => {
      const live = journal.get("notification", event.key);
      if (!live || live.eventId !== event.eventId || live.state !== event.state) return null;
      return journal.put("notification", event.key, { ...live, ...patch });
    });
  }
  async function flush() {
    for (const original of journal.rows("notification")) {
      if (owners.has(original.eventId) || !["pending", "sending", "send_unknown"].includes(original.state)) continue;
      owners.add(original.eventId);
      try {
        let event = journal.get("notification", original.key);
        if (!event || event.eventId !== original.eventId || !["pending", "sending", "send_unknown"].includes(event.state)) continue;
        if (!authorized(event)) { transition(event, { state: "suppressed" }); continue; }
        if (!eligible(event)) continue; // unknown freshness is not revoked consent
        // A restart between sending and ack is ambiguous too. An unqueryable
        // router leg never gets a blind repeat (same ID is not a dedupe promise).
        if (event.state !== "pending") {
          const receipt = lookup ? await lookup(event.eventId) : null;
          if (receipt?.state === "accepted") { transition(event, { state: "accepted" }); continue; }
          if (receipt?.state !== "not_sent") { transition(event, { state: "send_unknown" }); continue; }
        }
        // Recheck authority after an awaited lookup, then claim the durable
        // state immediately before transport. No await separates claim/send.
        if (!authorized(event)) { transition(event, { state: "suppressed" }); continue; }
        if (!eligible(event)) continue;
        event = transition(event, { state: "sending" });
        if (!event) continue;
        try {
          if (typeof send !== "function") throw new Error("The completion router isn't connected");
          const receipt = await send({ ...event, tag: event.eventId, message: `Working on test target ${event.targetId} · checked ${new Date(event.checkedAt).toISOString()}`, request: event.request });
          const state = receipt?.state === "accepted" ? "accepted" : receipt?.state === "not_sent" ? "pending" : "send_unknown";
          transition(event, { state });
        } catch (e) {
          // A throw by itself does not prove that transport did not send.
          transition(event, { state: "send_unknown", error: "Completion delivery couldn't be confirmed" });
        }
      } finally { owners.delete(original.eventId); }
    }
  }
  return { commit, flush, read: (facts) => journal.get("notification", key(facts)),
    suppress(request) { for (const e of journal.rows("notification")) if (e.request.projectSlug === request.projectSlug && e.request.requestId === request.requestId && ["pending", "sending", "send_unknown"].includes(e.state)) journal.put("notification", e.key, { ...e, state: "suppressed" }); },
  };
}
