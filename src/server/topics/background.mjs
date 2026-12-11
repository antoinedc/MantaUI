// background.mjs — which messages of a conversation were NOT typed by a person (consolidated work, spec §7.6). They never start a topic and are
// counted apart. Recognised by facts only: the sender recorded at the prompt chokepoint (see `originVerdict`: a person's message is one recorded
// `user` or a command the person ran; after the record began, anything else is a program's), and, for a message from before the record began, a
// sender's own prefix (a peer session, an inbound webhook), text equal to a scheduled prompt or a routine's moved-in notes, and — for follow-ups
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
 * Is this message the founder's? One rule, shared by the migration and the live floor (3a, 3c): do not write a second one.
 *
 * Since the box began recording who sent each prompt (`coverageStart`, the oldest record of the origin store) EVERY composer send has a `user`
 * record and a message with any other record, `unknown` included, or with none came through the box from a program (a tracker notice, a scheduled
 * retry, a live check, a monitor report written straight into OpenCode). A slash command the person ran has its own record (`commandOf`).
 * A message from before that date has no record to read, so it is a person's unless the text itself gives it away (prefix, scheduled, repeated).
 *
 * @param {{ rec?: { origin?: string }|null, command?: object|null, at?: number, coverageStart?: number|null }} m
 * @returns {{ person: true } | { person: false, why: string } | { person: "unless-flagged" }}
 */
export function originVerdict({ rec = null, command = null, at, coverageStart = null }) {
  if (rec?.origin === "user" || command) return { person: true };
  if (rec?.origin) return { person: false, why: `origin:${rec.origin}` };
  const predates = coverageStart == null || (Number.isFinite(at) && at < coverageStart);
  return predates ? { person: "unless-flagged" } : { person: false, why: "no origin record" };
}

/**
 * The founder test over one conversation's messages (`at` in ms, `text`): who typed each one. A message that is a person's is null.
 * @param {{ originOf?: (messageId: string) => { origin?: string, sourceRef?: string|null } | null, commandOf?: (messageId: string) => object | null,
 *   coverageStart?: number | null, scheduled?: Set<string> }} deps
 * @returns {(messages: { id: string, at?: number, text: string }[]) => Map<string, string|null>}  message id → why it is background, or null for a person's message
 */
export function createBackgroundClassifier({ originOf = () => null, commandOf = () => null, coverageStart = null, scheduled = new Set() } = {}) {
  return function classify(messages) {
    const seen = new Map();
    for (const m of messages) {
      const t = normalizeText(m.text);
      if (t.length >= REPEAT_MIN_CHARS) seen.set(t, (seen.get(t) ?? 0) + 1);
    }
    const out = new Map();
    for (const m of messages) {
      const v = originVerdict({ rec: originOf(m.id), command: commandOf(m.id), at: m.at, coverageStart });
      if (v.person === true) {
        out.set(m.id, null); // typed in the app, or a command the person ran: never background, whatever its text looks like
        continue;
      }
      let why = v.person === false ? v.why : null;
      if (!why) {
        const t = normalizeText(m.text);
        if (BACKGROUND_PREFIXES.some((p) => String(m.text ?? "").trimStart().startsWith(p))) why = "prefix";
        else if (t && scheduled.has(t)) why = "scheduled";
        else if ((seen.get(t) ?? 0) >= REPEAT_MIN_COUNT) why = "repeated";
      }
      out.set(m.id, why);
    }
    return out;
  };
}
