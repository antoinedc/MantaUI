// The `notify` tool's route (spec docs/superpowers/specs/2026-12-26-notify-by-judgment.md §3.1-§3.3): the chat decides, the box checks the
// facts (who is calling, is the question still open, was it already sent, is the user looking) and says what happened. Reminders and other
// system senders call `fireNotify` directly and are not gated here.

const LEDGER_KEY = "notify:ledger";
const DAY_MS = 24 * 3_600_000;
const CARD_KEEP_MS = 30 * DAY_MS;

export const REPLIES = Object.freeze({
  sent: (n) => `Sent. ${n} notification${n === 1 ? "" : "s"} went out in the last 24 hours, this one included.`,
  looking: "Not sent: the user is looking at this project now.",
  answered: "Not sent: that question is already answered.",
  otherProject: "Not sent: that card isn't an open question of this project.",
  already: "Not sent: the user was already notified of that question.",
  unreachable: "Not sent: the phone couldn't be reached. Try again in a few minutes.",
  passed: "Not sent: only a chat with the user can notify them. This was passed to the project's chat, which decides.",
});

/** Which cards were notified, and when notifications went out in the last 24 hours: one `work_meta` row, so a restart keeps both. */
export function createNotifyLedger(handle, now = Date.now) {
  const load = () => {
    const row = handle.get("SELECT value FROM work_meta WHERE key=?", LEDGER_KEY);
    const v = row ? JSON.parse(row.value) : {};
    const t = now();
    return {
      cards: Object.fromEntries(Object.entries(v.cards ?? {}).filter(([, at]) => t - at < CARD_KEEP_MS)),
      sends: (v.sends ?? []).filter((at) => t - at < DAY_MS),
    };
  };
  const save = (v) => handle.run("INSERT OR REPLACE INTO work_meta(key,value,at) VALUES (?,?,?)", LEDGER_KEY, JSON.stringify(v), now());
  return {
    wasNotified: (card) => load().cards[card] != null,
    noteCard: (card) => { const v = load(); v.cards[card] = now(); save(v); },
    forgetCard: (card) => { const v = load(); delete v.cards[card]; save(v); },
    noteSend: () => { const v = load(); v.sends.push(now()); save(v); },
    sendsInDay: () => load().sends.length,
  };
}

/**
 * @param {object} deps
 *   conversationKind(sid) → "human" | "machine" | "unknown"; projectOfSession(sid) → slug|null; reachOf(sid) → the caller's `projectScope` kind
 *   ("all": Manta's own and an agent's own conversation, which may notify for any project's card); projectName(slug) → string|null;
 *   openCards() → the Needs-you entries open NOW (`decisionEntries`), each with its `project`; isViewing(project);
 *   send(payloadArgs) → fireNotify; sendCard(args) → fireCard; news → `createNews`; ledger → `createNotifyLedger`
 */
export function createNotify({ conversationKind, projectOfSession, reachOf = async () => "project", projectName = async () => null, openCards, isViewing, send, sendCard, news, ledger, log = console.log, warn = console.warn }) {
  const attempt = async (what, fn, fallback) => {
    try { return await fn(); } catch (e) { warn(`[notify] couldn't ${what}: ${e?.message ?? e}`); return fallback; }
  };
  const refuse = (reason, message, sessionID, card) => {
    log(`[push] not-sent reason=${reason} source=chat sid=${sessionID ?? null}${card ? ` card=${card}` : ""}`);
    return { sent: false, message };
  };

  return async function notify({ message, title, urgent, card, sessionID }) {
    const sid = typeof sessionID === "string" && sessionID ? sessionID : null;
    const key = typeof card === "string" && card.trim() ? card.trim() : null;
    // a lookup that fails never loses a push the user asked for
    const kind = sid ? await attempt("tell what kind of session asks", () => conversationKind(sid), "unknown") : "unknown";
    const own = sid ? await attempt("place the session", () => projectOfSession(sid), null) : null;

    let source = "chat";
    if (kind === "machine") {
      if (own) {
        news.refused({ project: own, sessionId: sid, message, title, urgent, card: key });
        return refuse("machine", REPLIES.passed, sid, key);
      }
      source = "no-chat"; // a task of no project has no chat to pass it to: the box sends it
    }

    let entry = null;
    if (key) {
      entry = (await openCards()).find((e) => e.id === key) ?? null;
      if (!entry) return refuse("answered", REPLIES.answered, sid, key);
      if (own && entry.project !== own && (await attempt("tell what the session may reach", () => reachOf(sid), null)) !== "all") return refuse("other-project", REPLIES.otherProject, sid, key);
      if (ledger.wasNotified(key)) return refuse("already", REPLIES.already, sid, key);
    }
    const project = entry ? entry.project : own;
    if (!urgent && project && isViewing(project)) return refuse("viewing", REPLIES.looking, sid, key);

    // (reserved in the same tick as the check above, before the send: a second call for the card is refused while this one sends)
    if (key) ledger.noteCard(key);
    let out;
    try {
      if (entry) {
        const name = project ? await attempt("name the project", () => projectName(project), null) : null;
        out = await sendCard({ entry, message, title, urgent, project, projectName: name ?? project, source });
      } else out = await send({ message, title, urgent, sessionID: sid, source });
    } catch (e) {
      if (key) ledger.forgetCard(key);
      throw e;
    }
    // answered while it waited to be said in a voice call: nothing was sent
    if (out?.withdrawn) {
      if (key) ledger.forgetCard(key);
      return refuse("answered", REPLIES.answered, sid, key);
    }
    if (out?.unreached) {
      if (key) ledger.forgetCard(key);
      return refuse("unreachable", REPLIES.unreachable, sid, key);
    }
    if (key) news.withdraw(key);
    return { sent: true, message: REPLIES.sent(ledger.sendsInDay()) };
  };
}
