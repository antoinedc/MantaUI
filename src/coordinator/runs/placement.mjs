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
const LOOK = String.raw`(?:open|read|list|search|access|touch|look(?:ing)?\s+(?:in|into|inside|at))(?:ing)?`;
const SHOW = String.raw`(?:print|copy|cat|inspect|view|show)(?:ing)?`;
const NEXT = String.raw`(?:\s*,\s*(?:(?:or|and|nor)\s+)?|\s+(?:or|and|nor)\s+)`;
/** Other things in the same list: names in backticks, paths and file names, and the words around them. */
const LISTED = String.raw`(?:\x60[^\x60\s]*\x60|[^\s,\x60]*[./_][^\s,\x60]*|,|(?:or|and|nor|any|anything|other|the|a|in|inside|under|of|files?|folders?|credentials?|secrets?)(?![\w-]))`;
const FORBIDDEN = new RegExp(
  String.raw`\b(?:do not|don['’]t|never|must not|no)\b\**\s+(?:(?:${LOOK}|${SHOW})${NEXT})*${LOOK}(?:${NEXT}(?:${LOOK}|${SHOW}))*(?![\w-])(?:\s*${LISTED})*[\s\x60"'*(]*$`,
  "i",
);
/** What may follow: more names, then perhaps `, not even …` with no instruction slipped into it. */
const INSTRUCTION = String.raw`(?:,|\bthen\b|\band\b)\s*(?:then\s+|just\s+)?(?:open|read|use|source|cat|load|take|get|fetch|pass|export|copy|run)\b`;
const ONLY_NAMES = new RegExp(String.raw`^(?:[\s\x60"'*)]|${LISTED})*(?:,\s*not even\b(?!.*${INSTRUCTION}).*)?$`, "i");
const TURNS = /\b(?:unless|except|but|than|besides|apart|instead|only|directly|yourself|by hand|by reference|until|without|before|after|when|if)\b/i;
const SENTENCE_END = /\n|[.!?;:](?=\s|$)/g;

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
  return FORBIDDEN.test(text.slice(start, at)) && ONLY_NAMES.test(text.slice(at + length, end)) && !TURNS.test(text.slice(start, end));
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
