// The words of the ask record (spec 2026-12-26-asks §2.5): the check on a title and a sub-line, the box's own sentences, and the note the
// lead reads. Pure.

export const TITLE_MAX = 60;
export const NOW_MAX = 90;
const NOTE_MESSAGE_MAX = 200;

// A file name by its extension. A capitalised "Name.js" is a product ("Node.js"), not a file.
const FILE_NAME = /\b[\w-]+\.(?:mjs|cjs|jsx?|tsx?|json|md|ya?ml|swift|py|sh|css|html|sqlite)\b/gi;
const PRODUCT_NAME = /^[A-Z][A-Za-z0-9]*\.js$/;
// Four or more hyphenated parts name a branch, unless they read as words ("state-of-the-art": a linking word and no number).
const SLUG = /\b[a-z0-9]+(?:-[a-z0-9]+){3,}\b/gi;
const LINKING_WORD = /-(?:of|the|to|and|for|in|on|a)-/i;
// Three or more names joined by slashes are a path, unless every one is capitalised or a number ("CSV/PDF/Excel").
const SLASHED = /[\w.-]+(?:\/[\w.-]+){2,}/g;
const any = (text, re, technical) => [...text.matchAll(re)].some((m) => technical(m[0]));

// What makes a line technical. The first that matches names the reason.
const TECHNICAL = [
  ["backticks", (t) => t.includes("`")],
  ["a commit", (t) => /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i.test(t)],
  ["an item number", (t) => /#\d+|\bitm_\w+|\b(?:item|issue|ticket|pr|pull request)\s+#?\d+/i.test(t)],
  ["a branch", (t) => /\b(?:origin|feat|feature|fix|hotfix|bugfix|chore|docs|release)\/[\w.-]+/.test(t) // lowercase: "Docs/help" is prose
    || /\bbranch\s+\S*[\w][-/_]\S+/i.test(t)
    || any(t, SLUG, (s) => /(?:^|-)\d+(?:-|$)/.test(s) || !LINKING_WORD.test(s))],
  ["a path", (t) => /(?:^|[\s("'])(?:~|\.{1,2})?\/[\w.-]+|[\w-]+\/[\w-]+\.[a-z]{1,5}\b/i.test(t.replace(FILE_NAME, (f) => (PRODUCT_NAME.test(f) ? "x" : f)))
    || any(t, SLASHED, (p) => p.split("/").some((part) => /^[a-z._]/.test(part)))
    || any(t, FILE_NAME, (f) => !PRODUCT_NAME.test(f))],
];

/** Why `text` can't be a title or sub-line of at most `max` characters, or null when it can. */
export function textProblem(text, max) {
  if (typeof text !== "string" || !text.trim()) return "it is empty";
  if (/[\r\n]/.test(text)) return "it must be one line";
  if (text.trim().length > max) return `it is over ${max} characters`;
  const hit = TECHNICAL.find(([, technical]) => technical(text));
  return hit ? `it holds ${hit[0]}; say it in the user's everyday words` : null;
}

const clockTime = (at) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/**
 * What is happening with an open ask now. The lead's own `now` shows only while a run is live; otherwise the box says it.
 * `runs`: the statuses of the ask's live runs; `question`: a card of the ask is waiting; `since`: the last movement.
 */
export function subLine({ now = null, runs = [], question = false, since }) {
  if (question) return "Waiting for your answer";
  if (runs.includes("running")) return now || "Working on it";
  if (runs.length) return "Waiting to start";
  return `Nothing running since ${clockTime(since)}`;
}

export const askLine = (a) => `- ${a.id}: ${a.title}`;

/** One waiting message, with the id the lead names it by. */
export const messageLine = (m) => {
  const line = String(m.text ?? "").replace(/\s+/g, " ").trim();
  return `- ${m.id}: "${line.length > NOTE_MESSAGE_MAX ? `${line.slice(0, NOTE_MESSAGE_MAX)}…` : line}"`;
};

/** The note's lines: the open asks and the earlier messages nobody has decided. Empty when there is neither. */
export function noteText({ asks, undecided, withProject = false }) {
  const parts = [];
  if (asks.length) parts.push(`Open asks:\n${asks.map((a) => `${askLine(a)}${withProject ? ` (${a.project_slug})` : ""}`).join("\n")}`);
  if (undecided.length) parts.push(`Earlier messages not yet recorded with the ask tool:\n${undecided.map(messageLine).join("\n")}`);
  return parts.join("\n\n");
}

const STALE_DO =
  "(`finish` it if the user has the result: delivered, live or accepted; waiting for them to try it is finished. `drop` it if cancelled. Else set a true `now` that says what it waits for)";

/**
 * The per-reply note where side chats are on (its own text: the one above belongs to the trial). For the main conversation: the user's
 * messages nobody has filed (`unfiled`: `{id, text, part}`, `part` when only that part of a read message is left), the lines where nothing
 * has started (`idle`) and those that look finished or out of date (`stale`). For a working conversation: its own line when it looks so
 * (`own`). Empty when there is none of them.
 */
export function lineNoteText({ unfiled = [], idle = [], stale = [], own = [], withProject = false }) {
  const parts = [];
  const one = (m) => {
    const line = m.text ? messageLine(m) : `- ${m.id}`;
    return m.part ? `${line} (only this part is left: open a line for it if it asks for something new, else close it with none)` : line;
  };
  const named = (a) => `${askLine(a)}${withProject ? ` (${a.project_slug})` : ""}`;
  const standing = (a) => `${named(a)} | now: ${a.now_text ?? "nothing said"}`;
  if (unfiled.length) parts.push(`The user's messages not filed on the list yet (file each with ask_line):\n${unfiled.map(one).join("\n")}`);
  if (idle.length) parts.push(`Lines where nothing has started (\`finish\` one that is already done; else start it, or do the work and keep it with now):\n${idle.map(named).join("\n")}`);
  if (stale.length) parts.push(`Lines that look finished or out of date ${STALE_DO}:\n${stale.map(standing).join("\n")}`);
  if (own.length) parts.push(`This line looks finished or out of date ${STALE_DO}:\n${own.map(standing).join("\n")}`);
  return parts.join("\n\n");
}
