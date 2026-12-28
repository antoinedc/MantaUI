// Where a handed-off task runs. Pure: the job record as it is about to be launched and the facts read for it. `why` is logged, never shown.
import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { SECRETS_DIRNAME } from "../../shared/paths.mjs";
import { PACK_ROOTS } from "../workers/packs.mjs";
import { recipeOf } from "./settings.mjs";

const box = (why) => ({ on: "box", why });

/** `~/…`, `$HOME/…` or `/…` where a path can begin (also in bold or a quote): not inside a URL or a relative path. */
const PATH = /(?<=(?:^|[\s"'`(\[{<>=:,;|“‘«])\**)(?:~|\$HOME)?\/(?!\/)[^\s"'`<>()\[\]{},;|:”’»]*/g;
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()\[\]]*/gi;
/** A machine has these of its own. */
const SYSTEM = /^\/(usr|etc|bin|sbin|lib[^/]*|dev|proc|sys|run|var|opt)(\/|$)/;
const under = (path, root) => path === root || path.startsWith(root + sep);

// The one exception: briefs tell a task to keep out of the secrets folder, and such a sentence asks nothing of this box. It must be
// plainly that: "do not / never / no" + opening, reading, listing… + (other names) + the folder itself, with nothing in the sentence that
// could turn it round and only more names (or `not even …`) after the folder. Anything else counts as a use.
// Read word by word, each word looked at once: a pattern over the whole sentence took seconds on an ordinary one with a few paths.
const LOOK = /^(?:open|read|list|search|access|touch)(?:ing)?$/i;
const SHOW = /^(?:print|copy|cat|inspect|view|show)(?:ing)?$/i;
const JOINER = /^(?:or|and|nor)$/i;
const NAMING = /^(?:or|and|nor|any|anything|other|the|a|in|inside|under|of|files?|folders?|credentials?|secrets?)$/i;
const INSTRUCTION = /^(?:open|read|use|source|cat|load|take|get|fetch|pass|export|copy|run)\b/i;
/** The same, right after a `;`. */
const NEXT_INSTRUCTION = /[\s*\x60"'(]*(?:(?:then|just|but)\s+)?(?:open|read|use|source|cat|load|take|get|fetch|pass|export|copy|run)\b/iy;
const TURNS = /\b(?:unless|except|but|than|besides|apart|instead|only|directly|yourself|by hand|by reference|until|without|before|after|when|if)\b/i;
const SENTENCE_END = /\n|[.!?;:](?=\s|$)/g;

/** A sentence's words; a comma is a word of its own. */
const wordsOf = (text) => text.match(/,|[^\s,]+/g) ?? [];
/** `word` without the marks at either end that are in `marks`. */
function bare(word, marks) {
  let from = 0;
  let to = word.length;
  while (from < to && marks.includes(word[from])) from++;
  while (to > from && marks.includes(word[to - 1])) to--;
  return word.slice(from, to);
}
/** May stand in a list of things not to open: a comma, a name in backticks, a path or file name, or a word around them. */
const isName = (word) =>
  word === "," || (word.includes("\x60") ? word.length > 1 && word.indexOf("\x60", 1) === word.length - 1 && word[0] === "\x60" : /[./_]/.test(word) || NAMING.test(word));

/** Do `words` (up to the folder) end in "do not open, read or list" + other names? */
function forbids(words) {
  const word = (i) => bare(words[i] ?? "", "*()-_");
  let i = words.length - 1;
  while (i >= 0 && isName(words[i])) i--;
  let looks = false;
  for (;;) {
    // one verb ending at `i`, also "look into" and "looking at" ("in" and "inside" were passed over as names)
    if (/^(?:into|at)$/i.test(word(i)) && /^look(?:ing)?$/i.test(word(i - 1))) i--;
    const verb = word(i);
    const look = LOOK.test(verb) || (/^look(?:ing)?$/i.test(verb) && /^(?:in|inside|into|at)$/i.test(word(i + 1)));
    if (!look && !SHOW.test(verb)) return false;
    looks ||= look;
    let before = i - 1;
    if (JOINER.test(word(before))) before--;
    if (words[before] === ",") before--;
    const another = before < i - 1 && (LOOK.test(word(before)) || SHOW.test(word(before)) || /^(?:in|into|inside|at|look|looking)$/i.test(word(before)));
    i = another ? before : i - 1;
    if (!another) break;
  }
  const no = word(i).toLowerCase();
  return looks && (no === "never" || no === "no" || no === "don't" || no === "don’t" || (no === "not" && /^(?:do|must)$/i.test(word(i - 1))));
}

/** Is what follows the folder only more names, then perhaps `, not even …` with no instruction slipped into it? */
function onlyNames(words) {
  const word = (i) => bare(words[i] ?? "", "*()\"'\x60");
  let i = 0;
  while (i < words.length && (isName(words[i]) || word(i) === "" || isName(bare(words[i], "*()\"'")))) i++;
  if (i === words.length) return true;
  if (words[i - 1] !== "," || !/^not$/i.test(word(i)) || !/^even\b/i.test(word(i + 1))) return false;
  for (let k = i + 2; k < words.length; k++) {
    if (words[k] !== "," && !/^(?:then|and)$/i.test(word(k))) continue;
    const next = /^(?:then|just)$/i.test(word(k + 1)) ? k + 2 : k + 1;
    if (INSTRUCTION.test(word(next))) return false;
  }
  return true;
}

/** Is the path found at `at` in `text` in a sentence that only forbids it? */
function onlyForbidden(text, at, length) {
  let start = 0;
  let end = text.length;
  for (const mark of text.matchAll(SENTENCE_END)) {
    if (mark.index < at) start = mark.index + 1;
    else if (mark.index >= at + length - 1) {
      end = mark.index;
      break;
    }
  }
  if (TURNS.test(text.slice(start, end))) return false;
  NEXT_INSTRUCTION.lastIndex = end + 1;
  if (text[end] === ";" && NEXT_INSTRUCTION.test(text)) return false;
  // (quotes and brackets that open the folder's own name are no word)
  const words = wordsOf(text.slice(start, at));
  while (words.length && bare(words.at(-1), "\x60\"'*(") === "") words.pop();
  return forbids(words) && onlyNames(wordsOf(text.slice(at + length, end)));
}

/** Where `path` really is, or null when there is nothing. A place that can't be looked into counts as there. */
function onDisk(path) {
  try {
    return realpathSync(path);
  } catch (e) {
    return ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(e.code) ? null : path;
  }
}

/**
 * The first path `text` names that only this box has, as an absolute path, or null. `project`: the task's project folder, which a
 * machine gets a clone of. A machine also gets the agent's files (`PACK_ROOTS`) and has `~/.local/bin` and the system folders.
 */
export function boxOnlyPath(text, { home, project, realpath = onDisk }) {
  const real = (path) => realpath(path) ?? path;
  const packed = [...PACK_ROOTS, ".local/bin"].map((r) => join(home, r));
  const shared = new Set([real(home), real("/tmp")]);
  const projectDir = real(project);
  const words = String(text ?? "").replace(URL_TEXT, " ");
  const secrets = join(home, SECRETS_DIRNAME);
  for (const { 0: found, index } of words.matchAll(PATH)) {
    const path = resolve(found.replace(/[.!?*]+$/, "").replace(/^(~|\$HOME)(?=\/|$)/, () => home));
    if (path === "/" || SYSTEM.test(path) || packed.some((r) => under(path, r))) continue;
    // (the folder only: a file named inside it is a use, or unclear)
    if (path === secrets && onlyForbidden(words, index, found.length)) continue;
    const there = realpath(path);
    if (there && !shared.has(there) && !under(there, projectDir)) return path;
  }
  return null;
}

export const UNSAFE_SERVER = "the server's safety check failed";

/** What the task is, whoever has room: → why it can only run on the box, or null. */
function unsuitable(job, boxOnly) {
  if (job.onBox) return "the lead kept it on the box";
  if (job.isolation !== "worktree") return "the task has no worktree of its own";
  if (job.launch?.model?.providerID !== "anthropic") return "not a Claude model";
  if (job.routine) return "a routine";
  if (job.architect) return "the Architect";
  if (job.continues && job.place?.on !== "machine") return "a round of a task that ran on the box";
  if (boxOnly !== null) return "the brief names a file that is only on the box"; // (without the path: it may name a secret)
  return null;
}

/**
 * A server of the user's own: it has no list of projects or agents and no limit of money. `facts`: { reachable, walls (its latest
 * safety check; only `false` keeps a task off), snapshotReady, room, baseExists, boxOnly }.
 */
export function placeOnServer(job, { reachable, walls, snapshotReady, room, baseExists, boxOnly }) {
  const why = unsuitable(job, boxOnly);
  if (why) return box(why);
  if (!reachable) return box("the server can't be reached");
  if (walls === false) return box(UNSAFE_SERVER);
  if (!snapshotReady) return box("the project is not prepared on the server");
  if (!(room > 0)) return box("the server is full");
  if (!baseExists) return box("the base commit is not in the project's folder");
  return { on: "machine", why: "every condition holds" };
}

/**
 * Freestyle's. `facts`: { settings (workers.json, or null), projectId, snapshotReady, machines (running now), spentUsd (today), baseExists,
 * blocked (why the account takes no task now, or nothing), boxOnly (what `boxOnlyPath` found in the brief) }.
 * A fact that could not be read is missing, and a missing fact keeps the task on the box.
 */
export function placeRun(job, { settings, projectId, snapshotReady, machines, spentUsd, baseExists, blocked, boxOnly }) {
  if (settings?.enabled !== true) return box("workers are off");
  if (!recipeOf(settings, projectId)) return box("the project is not listed");
  const agent = job.agent?.startsWith("agent-") ? job.agent.slice("agent-".length) : null;
  if (!agent || (settings.agents !== "all" && !settings.agents?.includes(agent))) return box("the agent is not listed");
  const why = unsuitable(job, boxOnly);
  if (why) return box(why);
  if (blocked) return box(`the account takes no task now (${blocked})`);
  if (!snapshotReady) return box("no snapshot of the project is ready");
  if (!(machines < settings.maxMachines)) return box("the machine limit");
  if (!(spentUsd < settings.dailyUsd)) return box("the daily limit");
  if (!baseExists) return box("the base commit is not in the project's folder");
  return { on: "machine", why: "every condition holds" };
}
