// What the box knows, and says, about how a background job ended. Pure; shared by the box (the result the lead receives, Fleet's ended row)
// and the chat's task card (which drops these lines: its chip already says the state).
//
// Two kinds of text, neither a verdict:
//  - the agent's own one-liner — the label of its last `request_report` in the round, else the first line of its final message;
//  - facts the box observed when the job ended — which commands the job's session had started and were still running.

export const END_LINE_MAX = 160;
const COMMAND_MAX = 120;
const SHOWN_COMMANDS = 3;

export const END_LINE_PREFIX = "Its own line: ";
export const STILL_RUNNING_PREFIX = "Still running when it ended: ";
export const COULDNT_CHECK_COMMANDS = "Couldn't check for commands still running";

/** The lines of a result's header block that the task card does not show (it names the state itself). */
export const isEndFactLine = (line) =>
  typeof line === "string" && (line.startsWith(END_LINE_PREFIX) || line.startsWith(STILL_RUNNING_PREFIX) || line === COULDNT_CHECK_COMMANDS);

/** The first non-empty line of `text`, on one line, at most `max` characters (an ellipsis marks a cut). "" when there is none. */
export function firstLine(text, max = END_LINE_MAX) {
  if (typeof text !== "string") return "";
  const line = (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/**
 * The agent's own one-liner for a round: the label of the LAST `request_report` call that completed in `messages` (this round's messages), else the
 * first line of its final message. Nothing here reads a name or a fixed word list.
 * @param {{ messages?: object[], resultText?: string|null }} a
 * @returns {string|null}
 */
export function endLineOf({ messages, resultText }) {
  let last = null;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.info?.role !== "assistant") continue;
    for (const p of m.parts ?? []) {
      if (p?.type === "tool" && p.tool === "request_report" && p.state?.status === "completed") last = p;
    }
  }
  const label = typeof last?.state?.input?.label === "string" ? firstLine(last.state.input.label, END_LINE_MAX) : "";
  return label || firstLine(resultText ?? "") || null;
}

export const REDACTED = "[REDACTED]";
// A value as a shell writes it: "double" (with \" inside), 'single', or bare; an unterminated quote loses the word after it.
const VALUE = String.raw`"(?:\\.|[^"\\])*"|'[^']*'|["']?[^\s"']+`;
// credential forms a command line carries that a token-format scanner has no rule for (the value after the marker is replaced, the marker stays)
const CREDENTIAL_FORMS = [
  new RegExp(String.raw`(\b(?:proxy-)?authorization\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s"']+`, "gi"),
  /(\bbearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  new RegExp(String.raw`(--(?:password|passwd|token|secret|api-?key|access-?key|auth-?token)(?:=|\s+))(?:${VALUE})`, "gi"),
  new RegExp(String.raw`(\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*=)(?:${VALUE})`, "gi"),
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(@)/gi,
];
/** A command line with the values of credential forms (an Authorization header, Bearer text, --token flags, SECRET=… variables, user:pass@ in a URL) replaced. */
export function redactCommandSecrets(command) {
  let out = String(command ?? "");
  for (const re of CREDENTIAL_FORMS) out = out.replace(re, (_m, pre, post) => `${pre}${REDACTED}${typeof post === "string" ? post : ""}`);
  return out;
}

/**
 * The commands the job's own session started that OpenCode still lists as running. `shells` is what the box read from OpenCode for the job's
 * folder; the list is per folder, so an entry counts only when it names this session (an entry that names none is skipped).
 * @param {object[]} shells `{ id, status, command, sessionID, startedAt }`
 * @param {string} sessionId
 * @returns {{ command: string, startedAt: number|null }[]}
 */
export function runningCommandsOf(shells, sessionId) {
  const seen = new Set();
  const out = [];
  for (const s of Array.isArray(shells) ? shells : []) {
    if (!s || s.status !== "running" || s.sessionID !== sessionId) continue;
    if (typeof s.id === "string") {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
    }
    const command = firstLine(redactCommandSecrets(s.command), COMMAND_MAX);
    if (command) out.push({ command, startedAt: Number.isFinite(s.startedAt) ? s.startedAt : null });
  }
  return out;
}

/**
 * The shell calls of a session's history that have no normal end: what a stop of OpenCode killed. A foreground call still "running", or ended
 * `aborted`; a background call with no result (a result ended by a signal is not a normal end). A call that never ran is not listed.
 * @param {object[]} assistant the session's raw assistant records
 * @param {object[]} results its raw synthetic records and pending inbox items (where a background command's result waits)
 * @returns {{ id: string, command: string }[]}
 */
export function cutShellCallsOf(assistant, results) {
  const ended = new Set();
  for (const r of Array.isArray(results) ? results : []) {
    const m = r?.metadata ?? r?.payload?.metadata;
    if (m?.source === "shell" && m.shellID && !m.signal) ended.add(m.shellID);
  }
  const cut = [];
  for (const record of Array.isArray(assistant) ? assistant : []) {
    for (const b of Array.isArray(record?.content) ? record.content : []) {
      if (b?.type !== "tool" || b.name !== "shell") continue;
      const st = b.state ?? {};
      const interrupted = st.status === "running" || (st.status === "error" && st.error?.type === "aborted" && !!b.time?.ran);
      // moved to the background (asked for, or by OpenCode): the call "completed" while the command went on
      const backgrounded = st.status === "completed" && st.metadata?.status === "running";
      if (interrupted || (backgrounded && !ended.has(st.metadata?.shellID))) cut.push({ id: b.id, command: String(st.input?.command ?? "") });
    }
  }
  return cut;
}

const minutesText = (ms) => {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
};

/**
 * "Still running when it ended: `npm test` (started 12 min before it ended)", up to three commands, then "and N more". null when nothing was
 * still running. `endedAt` is when the job ended: the fact is a snapshot taken then, so ages are measured to it, not to now.
 * @param {{ running?: { command: string, startedAt: number|null }[] }|null|undefined} commandsAtEnd
 * @param {number|null|undefined} endedAt
 */
export function stillRunningText(commandsAtEnd, endedAt) {
  const running = Array.isArray(commandsAtEnd?.running) ? commandsAtEnd.running : [];
  if (running.length === 0) return null;
  const shown = running.slice(0, SHOWN_COMMANDS).map((c) => {
    const age = Number.isFinite(c.startedAt) && Number.isFinite(endedAt) ? ` (started ${minutesText(endedAt - c.startedAt)} before it ended)` : "";
    return `\`${c.command}\`${age}`;
  });
  const more = running.length > SHOWN_COMMANDS ? `; and ${running.length - SHOWN_COMMANDS} more` : "";
  return `${STILL_RUNNING_PREFIX}${shown.join("; ")}${more}`;
}

/** The lines the result text carries for `commandsAtEnd`: the still-running fact, or the sentence saying it could not be checked. */
export function commandsLines(commandsAtEnd, endedAt) {
  if (commandsAtEnd?.checked === false) return [COULDNT_CHECK_COMMANDS];
  const text = stillRunningText(commandsAtEnd, endedAt);
  return text ? [text] : [];
}
