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
// what the box stopped: after waiting for them, or with the task (Stop, time limit, stall)
export const STOPPED_PREFIXES = { wait: "Stopped after waiting for it: ", with: "Stopped with it: " };
/** How a task is told to go on after its commands were cut short. */
export const BEFORE_RUNNING_AGAIN =
  "Before running a command again: check for partial output (files, logs, git state), then check whether anything it sends, publishes or deploys already took effect. Then pick up where you left off, from your branch's current state. Don't start over and don't redo what is already done. When you finish, report as you normally do.";

/** The lines of a result's header block that the task card does not show (it names the state itself). */
export const isEndFactLine = (line) =>
  typeof line === "string" &&
  ([END_LINE_PREFIX, STILL_RUNNING_PREFIX, ...Object.values(STOPPED_PREFIXES)].some((p) => line.startsWith(p)) || line === COULDNT_CHECK_COMMANDS);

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
// A value as a shell writes it: "double" (with \" inside), 'single', quotes escaped for a command inside a command (\"…\"), or bare; an unterminated
// quote loses the word after it.
export const VALUE = String.raw`\\+"(?:(?!\\+")[^\n])*\\+"|\\+'(?:(?!\\+')[^\n])*\\+'|"(?:\\.|[^"\\])*"|'[^']*'|(?:\\+)?["']?[^\s"']+`;
// credential forms a command line carries that a token-format scanner has no rule for (the value after the marker is replaced, the marker stays)
const CREDENTIAL_FORMS = [
  new RegExp(String.raw`(\b(?:proxy-)?authorization\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s"']+`, "gi"),
  /(\bbearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  // a header named for a secret (X-Api-Key: …, api-key: …, X-Auth-Token: …)
  new RegExp(String.raw`((?<![\w-])(?:(?:[A-Za-z0-9]+-)+(?:key|token|secret|password|auth)|api-?key)[ \t]*:=?[ \t]*(?:(?:bearer|basic|token)[ \t]+)?)(?!\[REDACTED\])(?:${VALUE})`, "gi"),
  // mysql's password is written against its flag (-pSECRET); with a space, the next word is a database
  new RegExp(String.raw`(\b(?:mysql|mysqldump|mysqladmin|mariadb(?:-dump|-admin)?)\b[^\n|;&]{0,200}?[ \t]-p)(?!\[REDACTED\])(?:${VALUE})`, "g"),
  new RegExp(String.raw`(--(?:password|passwd|token|secret|api-?key|access-?key|auth-?token)(?:=|\s+))(?:${VALUE})`, "gi"),
  new RegExp(String.raw`(\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*=)(?:${VALUE})`, "gi"),
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(@)/gi,
  // a JSON-style field with a secret name and a text value, escaped or not (counts such as "max_tokens": 4 stay)
  /(\\?["'][A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*\\?["']\s*:\s*)(?:\\"(?:(?!\\").)*\\"|"(?:\\.|[^"\\])*"|'[^']*')/gi,
  // sshpass -p and docker login -p take the password as the next word
  new RegExp(String.raw`(\bsshpass[ \t]+-p[ \t]*)(?:${VALUE})`, "g"),
  new RegExp(String.raw`(\bdocker[ \t]+login\b[^\n|;&]{0,200}?[ \t]-p[ \t]*)(?:${VALUE})`, "g"),
];
// curl -u / --user / -U user:password (a uid:gid pair stays)
const CURL_USER = new RegExp(String.raw`((?<!\S)(?:-[A-Za-z]*?[uU]|--(?:proxy-)?user)(?:=|[ \t]+)?)(${VALUE})`, "g");

/** A command line with the values of credential forms (an Authorization or key header, Bearer text, --token flags, SECRET=… variables, user:pass@ in a URL, curl -u, mysql -p, sshpass -p, docker login -p) replaced. */
export function redactCommandSecrets(command) {
  let out = String(command ?? "");
  for (const re of CREDENTIAL_FORMS) out = out.replace(re, (_m, pre, post) => `${pre}${REDACTED}${typeof post === "string" ? post : ""}`);
  if (/\bcurl\b/.test(out)) out = out.replace(CURL_USER, (all, flag, value) => (value.includes(":") && !/^\W*(\+|\d+:\d+\W*$)/.test(value) ? `${flag}${REDACTED}` : all));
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

// How opencode records a foreground command its own stop killed, besides "running" and `aborted`: the command usually dies first, and is then
// cancelled, not found, or "completed" with the signal.
const KILLED_MESSAGES = new Set(["Command cancelled", "Shell.NotFoundError"]);
const endedByItself = (st) =>
  st.status === "completed" ? !st.metadata?.signal : !(st.status === "running" || st.error?.type === "aborted" || KILLED_MESSAGES.has(st.error?.message));

const toolCallsOf = (record) => (Array.isArray(record?.content) ? record.content.filter((b) => b?.type === "tool") : []);

/**
 * The shell calls of a session's history that opencode's stop killed, and that the agent has had no turn about. A foreground call: one of the last
 * step that ran a tool, that did not end by itself. A background call: no result, or a kill result that arrived after the agent's last finished
 * step. A call that never ran is not listed.
 * @param {object[]} assistant the session's raw assistant records
 * @param {object[]} results its raw synthetic records and pending inbox items (where a background command's result waits)
 * @param {{ from?: number, before?: number }} [ran]  only the calls that started in this span (the life of the OpenCode process that stopped)
 * @returns {{ id: string, command: string }[]}
 */
export function cutShellCallsOf(assistant, results, { from = -Infinity, before = Infinity } = {}) {
  const steps = Array.isArray(assistant) ? assistant : [];
  const lastStep = steps.findLast((r) => toolCallsOf(r).some((b) => b.time?.ran));
  // (a step the stop cut has no finish: the agent has not had that turn)
  const lastTurnAt = steps.findLast((r) => r?.finish && r.finish !== "error")?.time?.created;
  const ended = new Set();
  for (const r of Array.isArray(results) ? results : []) {
    const m = r?.metadata ?? r?.payload?.metadata;
    if (m?.source !== "shell" || !m.shellID) continue;
    // (an inbox item is still waiting for its turn)
    // (a command stopped with opencode by systemd says `killed` and carries no signal)
    if (!(m.signal || m.killed) || (r.metadata && r.time?.created <= lastTurnAt)) ended.add(m.shellID);
  }
  const cut = [];
  for (const record of steps) {
    for (const b of toolCallsOf(record)) {
      if (b.name !== "shell" || !b.time?.ran || b.time.ran < from || b.time.ran >= before) continue;
      const st = b.state ?? {};
      // moved to the background (asked for, or by opencode): the call "completed" while the command went on
      const backgrounded = st.status === "completed" && st.metadata?.status === "running";
      const killed = backgrounded ? !ended.has(st.metadata.shellID) : record === lastStep && !endedByItself(st);
      if (killed) cut.push({ id: b.id, command: String(st.input?.command ?? "") });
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
 * `commandsAtEnd.stopped` ("wait" | "with"): the box stopped them, and the line says so instead.
 * @param {{ stopped?: string, running?: { command: string, startedAt: number|null }[] }|null|undefined} commandsAtEnd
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
  return `${STOPPED_PREFIXES[commandsAtEnd.stopped] ?? STILL_RUNNING_PREFIX}${shown.join("; ")}${more}`;
}

/** The lines the result text carries for `commandsAtEnd`: the still-running fact, or the sentence saying it could not be checked. */
export function commandsLines(commandsAtEnd, endedAt) {
  if (commandsAtEnd?.checked === false) return [COULDNT_CHECK_COMMANDS];
  const text = stillRunningText(commandsAtEnd, endedAt);
  return text ? [text] : [];
}
