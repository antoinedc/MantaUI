// background.mjs — which messages of a conversation were NOT typed by a person (consolidated work, spec §7.6). They never start a topic and are
// counted apart. Recognised, in this order, by facts only: the sender recorded at the prompt chokepoint (any origin but a person's or "unknown"),
// a sender's own prefix (a peer session, an inbound webhook), text equal to a scheduled prompt or a routine's moved-in notes, and — for follow-ups
// since deleted — the same long text sent again and again in one conversation. Pure.

/**
 * Text that opens a message a program wrote, not a person: a peer session or an inbound webhook (`peers.mjs`, `webhooks.mjs`), a plugin job's
 * completion (`capNotifier.mjs`), the result of a background job as older versions delivered it, and the summary a handoff posts into the next
 * conversation (its first heading is fixed: `## Goal`).
 */
export const BACKGROUND_PREFIXES = Object.freeze(['[Message from peer agent session "', '[Inbound webhook "', "[MantaUI capability job]", '[background job "', "## Goal"]);
/** One text of at least this many characters, sent this many times in one conversation, is a recurring follow-up, not a person. */
export const REPEAT_MIN_CHARS = 80;
export const REPEAT_MIN_COUNT = 3;
/** The planner reads message text cut to this many characters; every comparison is made on the same cut. */
export const TEXT_CUT = 600;

/** Whitespace collapsed, trimmed, cut: the form two texts are compared in. */
export const normalizeText = (t) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, TEXT_CUT);

/** The comparison forms of every scheduled prompt (with and without the notes a moved routine sends once). @param {{prompt?: string, preamble?: string}[]} jobs */
export function scheduledTexts(jobs) {
  const out = new Set();
  for (const j of jobs ?? []) {
    if (typeof j?.prompt === "string" && j.prompt.trim()) {
      out.add(normalizeText(j.prompt));
      if (typeof j.preamble === "string" && j.preamble.trim()) out.add(normalizeText(`${j.preamble}\n\n${j.prompt}`));
    }
  }
  out.delete("");
  return out;
}

/**
 * @param {{ originOf?: (messageId: string) => { origin?: string, sourceRef?: string|null } | null, scheduled?: Set<string> }} deps
 * @returns {(messages: { id: string, text: string }[]) => Map<string, string|null>}  message id → why it is background, or null for a person's message
 */
export function createBackgroundClassifier({ originOf = () => null, scheduled = new Set() } = {}) {
  return function classify(messages) {
    const seen = new Map();
    for (const m of messages) {
      const t = normalizeText(m.text);
      if (t.length >= REPEAT_MIN_CHARS) seen.set(t, (seen.get(t) ?? 0) + 1);
    }
    const out = new Map();
    for (const m of messages) {
      const rec = originOf(m.id);
      const t = normalizeText(m.text);
      let why = null;
      if (rec && rec.origin && rec.origin !== "user" && rec.origin !== "unknown") why = `origin:${rec.origin}`;
      else if (BACKGROUND_PREFIXES.some((p) => String(m.text ?? "").trimStart().startsWith(p))) why = "prefix";
      else if (t && scheduled.has(t)) why = "scheduled";
      else if ((seen.get(t) ?? 0) >= REPEAT_MIN_COUNT) why = "repeated";
      // a message a person typed (recorded origin "user") is never background, whatever its text looks like
      if (rec?.origin === "user") why = null;
      out.set(m.id, why);
    }
    return out;
  };
}
