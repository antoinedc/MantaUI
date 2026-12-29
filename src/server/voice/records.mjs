// What moved in the user's projects, from the box's own records: the tracker, the work feed, what waits for him and the local git history
// (spec 2026-12-29-voice-fluid-calls.md §3.3). No model and no call to the agent server, so it answers while that is frozen. It only reads:
// it gets named read functions. Titles go through `scrub` before they leave; when that can't run, only names and counts are used.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hardenGitArgs } from "../gitHardening.mjs";

const HOUR_MS = 60 * 60_000;
const PROJECT_MS = 1500; // one project's reads
const ALL_MS = 2500; // every project's reads and the check of their titles
const GIT_MS = 1000; // one folder's git calls
const ROOM = 180; // what is said
const BAR_MAX = 1200; // what the bar shows
const TITLE_MAX = 90; // a longer title is cut where it is spoken
const CHECKED_TITLES = 10; // of each list, the newest; the rest are counted, not named
const NAMES_MAX = 80; // of a sentence naming the projects that couldn't be read; longer, they are counted

const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };
const run = promisify(execFile);
const errorCode = (e) => e?.code ?? e?.name ?? "error";

/* ----- git ----- */

/** One folder's commits on the local copy of its default branch; [] for a folder that is no repository or whose default branch is unknown. */
async function folderCommits(folder, { from, to }, ms) {
  const signal = AbortSignal.timeout(ms);
  const env = { ...process.env, LC_ALL: "C" };
  const git = async (...args) => (await run("git", hardenGitArgs(["-C", folder, ...args]), { signal, env, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
  /** git's "no" (exit 1) is null; any other failure is thrown. */
  const ask = async (...args) => {
    try {
      return await git(...args);
    } catch (e) {
      if (e?.code === 1) return null;
      throw e;
    }
  };
  try {
    await git("rev-parse", "--git-dir");
  } catch (e) {
    if (e?.code === 128 && /not a git repository|cannot change to/i.test(e.stderr)) return [];
    throw e;
  }
  // the remote's default branch (origin/HEAD). A clone that doesn't record it: the only one of origin's main/master. With no remote:
  // the only local main/master. A local branch says nothing about what was merged when there is a remote.
  const exists = async (ref) => (await ask("show-ref", "--verify", "--quiet", ref)) !== null;
  const remote = await ask("symbolic-ref", "-q", "refs/remotes/origin/HEAD");
  let target = remote && (await exists(remote)) ? remote : null;
  const only = async (prefix) => {
    const found = [];
    for (const name of ["main", "master"]) if (await exists(`${prefix}/${name}`)) found.push(`${prefix}/${name}`);
    return found.length === 1 ? found[0] : null;
  };
  if (!target && (await git("remote")) === "") target = await only("refs/heads");
  else if (!remote) target = await only("refs/remotes/origin");
  if (!target) return [];
  const out = await git("log", "--first-parent", "--no-show-signature", `--since=${new Date(from).toISOString()}`, "--format=%H%x1f%ct%x1f%s%x1f%b%x1e", target, "--");
  return out
    .split("\x1e")
    .map((entry) => entry.trim().split("\x1f"))
    .filter(([sha]) => sha)
    .map(([sha, seconds, subject, body = ""]) => ({
      sha,
      at: Number(seconds) * 1000,
      // a pull request's merge commit carries its title in the body
      title: (/^Merge pull request /.test(subject) && body.trim().split("\n")[0]) || subject,
    }))
    .filter((c) => c.at >= from && c.at <= to);
}

/** `mergedCommits(slug, range)` over the project's registered folders. No fetch: what the box hasn't fetched isn't seen. */
export const mergedCommitsOf = (foldersOf, { gitMs = GIT_MS } = {}) => async (slug, range) => {
  const lists = await Promise.all((await foldersOf(slug)).map((folder) => folderCommits(folder, range, gitMs)));
  return [...new Map(lists.flat().map((c) => [c.sha, c])).values()]; // two folders may be one repository
};

/* ----- reading ----- */

/** `period` as a time range, in the box's time zone. */
function rangeOf(period, now) {
  if (period === "week") return { from: now - 7 * 24 * HOUR_MS, to: now };
  if (period === "recent") return { from: now - 24 * HOUR_MS, to: now };
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  if (period === "today") return { from: day.getTime(), to: now };
  const to = day.getTime() - 1;
  day.setDate(day.getDate() - 1);
  return { from: day.getTime(), to };
}

const EVENT_KINDS = ["state-set", "shipped"]; // what says a task was merged or finished
const newestFirst = (a, b) => b.at - a.at;

/**
 * A project's merged and finished work: `{ merged, finished }`, each `{ title, at }`, newest first. Git's commits of the range are its
 * merged work; the tracker's shipped records only when git has none (a squash has another id, so the two can't be matched). A shipped
 * task is never a finished one.
 */
function movedIn(events, commits) {
  const shipped = new Map(); // item → { title, at }
  const state = new Map(); // item → its last state change of the range
  for (const e of events) {
    if (e.kind === "shipped") shipped.set(e.itemId, { title: e.title, at: e.at });
    else if (e.kind === "state-set") state.set(e.itemId, { title: e.title, at: e.at, done: e.data?.state === "done" });
  }
  return {
    merged: (commits.length ? commits.map((c) => ({ title: c.title, at: c.at })) : [...shipped.values()]).sort(newestFirst),
    finished: [...state].filter(([id, s]) => s.done && !shipped.has(id)).map(([, s]) => s).sort(newestFirst),
  };
}

/** What of a project waits for the user. */
async function waitingIn(needs, slug, sessionProject) {
  const out = [];
  for (const q of needs.questions ?? []) if (q.project === slug && q.state === "open") out.push(...(q.questions ?? []).map((one) => one.question));
  for (const q of needs.chatQuestions ?? []) if ((await sessionProject?.(q.sessionId)) === slug) out.push(q.question);
  for (const w of needs.itemWaits ?? []) if (w.project === slug) out.push(w.title || w.question || w.text);
  for (const r of needs.reviews ?? []) if (r.project === slug && r.endedBlocked === true) out.push(r.name);
  for (const c of needs.changes ?? []) if (needs.changeProjects?.[c.id] === slug) out.push(c.summary ?? c.title);
  return out.filter(Boolean);
}

/**
 * @param {object} readers  `trackerEvents(slug, {from, to})`, `mergedCommits(slug, {from, to})`, `workProject(slug)`, `needsYou()`, and
 *   `sessionProject(sessionId)` for a question asked in a chat
 * @param {object} [options]
 * @param {(texts: string[]) => Promise<string[]|null>} [options.scrub]  `lookup.scrub`; without it no title is used
 * @returns {{ moved(a: { projects: {slug: string, name: string}[], period?: string, signal?: AbortSignal }): Promise<object>,
 *   one(a: { project: {slug: string, name: string}, signal?: AbortSignal }): Promise<object|null> }}
 */
export function createRecords(readers, { clock = realClock, scrub = null, warn = console.warn } = {}) {
  /** `read()`, given up after `ms`; an abort of `signal` rejects with its reason. */
  function within(read, ms, signal) {
    let timer, stop;
    const limit = new Promise((_, reject) => {
      timer = clock.setTimeout(() => reject(Object.assign(new Error("too slow"), { code: "timeout" })), ms);
      stop = () => reject(signal.reason);
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
    return Promise.race([Promise.resolve().then(read), limit]).finally(() => {
      clock.clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    });
  }

  /** `within`, a failure being said in the log (by its code) and answered with `undefined`. */
  async function tried(what, read, signal) {
    try {
      return await within(read, PROJECT_MS, signal);
    } catch (e) {
      signal?.throwIfAborted();
      warn(`[voice] couldn't read a project's ${what}: ${errorCode(e)}`);
      return undefined;
    }
  }

  /** The newest titles of each list without secrets and private numbers, the others empty; all empty when they can't be checked. */
  async function checkTitles(rows, ms, signal) {
    const lists = rows.flatMap((r) => [r.merged, r.finished, r.running, r.waiting]);
    const titles = lists.flatMap((list) => list.slice(0, CHECKED_TITLES)).map((title) => String(title ?? ""));
    if (!titles.length) return;
    let clean = null;
    try {
      // the check takes markdown off, "#" included: a task or pull request number is kept aside, the bar shows it
      const kept = titles.map((s) => s.replace(/(?<![\p{L}\p{N}#])#(?=\d{1,6}(?!\d))/gu, "\uE000"));
      clean = scrub ? await within(() => scrub(kept), ms, signal) : null;
    } catch (e) {
      signal?.throwIfAborted();
      warn(`[voice] couldn't check titles for secrets: ${errorCode(e)}`);
    }
    let i = 0;
    for (const list of lists) {
      for (let at = 0; at < list.length; at++) list[at] = at < CHECKED_TITLES && clean ? clean[i++].replaceAll("\uE000", "#") : "";
    }
  }

  const rowOf = ({ slug, name }, { merged, finished }, running = [], waiting = []) => ({
    slug,
    name,
    at: Math.max(0, ...merged.map((m) => m.at), ...finished.map((f) => f.at)) || null,
    merged: merged.map((m) => m.title),
    finished: finished.map((f) => f.title),
    running,
    waiting,
  });

  async function moved({ projects, period = "recent", signal }) {
    const label = ["today", "yesterday", "week", "recent"].includes(period) ? period : "recent";
    const startedAt = clock.now();
    const range = rangeOf(label, startedAt);
    const read = await Promise.all(projects.map(async (project) => {
      const found = await tried("records", async () => {
        const [events, commits] = await Promise.all([
          Promise.resolve().then(() => readers.trackerEvents(project.slug, { ...range, kinds: EVENT_KINDS })),
          Promise.resolve().then(() => readers.mergedCommits(project.slug, range)),
        ]);
        return movedIn(events, commits);
      }, signal);
      return { project, found };
    }));
    const rows = read.filter((r) => r.found && (r.found.merged.length || r.found.finished.length)).map((r) => rowOf(r.project, r.found));
    rows.sort((a, b) => Number(!a.merged.length) - Number(!b.merged.length) || newestFirst(a, b));
    await checkTitles(rows, Math.max(0, startedAt + ALL_MS - clock.now()), signal);
    const unread = read.filter((r) => !r.found).map((r) => r.project);
    return { rows, unread: unread.map((p) => p.slug), unreadNames: unread.map((p) => p.name), label };
  }

  /** The last 48 hours of one project, with what runs and waits now. `unread: true` when nothing was found and something couldn't be read. */
  async function one({ project, signal }) {
    const { slug } = project;
    const range = rangeOf("recent", clock.now());
    range.from -= 24 * HOUR_MS;
    const [events, commits, work, waiting] = await Promise.all([
      tried("tracker", () => readers.trackerEvents(slug, { ...range, kinds: EVENT_KINDS }), signal),
      tried("git history", () => readers.mergedCommits(slug, range), signal),
      tried("running tasks", () => readers.workProject(slug), signal),
      tried("questions", async () => waitingIn((await readers.needsYou()) ?? {}, slug, readers.sessionProject), signal),
    ]);
    const running = [...(work?.now ?? [])].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)).map((r) => r.title).filter(Boolean);
    const row = rowOf(project, movedIn(events ?? [], commits ?? []), running, waiting ?? []);
    if (!row.merged.length && !row.finished.length && !row.running.length && !row.waiting.length) {
      return [events, commits, work, waiting].includes(undefined) ? { ...row, unread: true } : null;
    }
    await checkTitles([row], GIT_MS, signal);
    return row;
  }

  return { moved, one };
}

/* ----- saying ----- */

const GAP = "\uE001"; // where a number was
const MORE_NUMBERS = "(?:(?:,[ \\t]*|[ \\t]+(?:and|et|&)[ \\t]+)#?\\d+)*";
const REFS = [
  new RegExp(`\\b(?:PRs?|pull[ -]requests?)[ \\t]*#?\\d+${MORE_NUMBERS}\\b`, "gi"),
  new RegExp(`(?<![\\p{L}\\p{N}&])#\\d+(?:(?:,[ \\t]*|[ \\t]+(?:and|et|&)[ \\t]+)#\\d+)*\\b`, "gu"),
  /(?<=\b(?:tasks?|tickets?|issues?|tâches?))[ \t]+\d+\b(?![.,:]\d|[ \t]*(?:%|times\b|fois\b))/gi,
  /\b(?:commits?[ \t]+)?(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi,
  /\bcommits?[ \t]+[0-9a-f]{7,40}\b/gi,
];

/** `text` without pull request and task numbers ("#12", "PR 12", "(#12)") and commit ids. */
export function withoutRefs(text) {
  let out = String(text);
  for (const ref of REFS) out = out.replace(ref, GAP);
  return out
    .replace(/[([][ \t]*\uE001(?:[ \t,/]*\uE001)*[ \t]*[)\]]/g, GAP)
    .replace(/^[ \t]*\uE001[ \t]*[:\-–—]?[ \t]*/gm, "")
    .replace(/(?:[ \t]*\uE001)+(?=[ \t]*(?:[.,;!?)\]]|$))/gm, "")
    .replace(/[ \t]*\uE001(?:[ \t]*\uE001)*[ \t]*/g, " ");
}

const listed = (names, and) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} ${and} ${names.at(-1)}`);
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const WORDS = {
  en: {
    and: "and",
    period: { today: "today", yesterday: "yesterday", week: "in the last 7 days", recent: "in the last 24 hours" },
    nothing: (when) => `Nothing was merged or finished ${when}.`,
    unread: (names) => `I couldn't read ${listed(names, "and")}.`,
    unreadCount: (n) => `I couldn't read ${count(n, "project", "projects")}.`,
    merged: (name, title, more) => `${name} merged ${title}${more ? `, and ${more} more` : ""}.`,
    mergedCount: (name, n) => `${name} merged ${count(n, "thing", "things")}.`,
    finished: (name, title, more) => `${name} finished ${title}${more ? `, and ${more} more` : ""}.`,
    finishedCount: (name, n) => `${name} finished ${count(n, "task", "tasks")}.`,
    running: (name, title) => (title ? `${name} is working on ${title}.` : `${name} has a task running.`),
    waiting: (name, title) => (title ? `${name} is waiting for you on ${title}.` : `${name} is waiting for you.`),
    mergedNames: (names, also) => `${also ? "Also merged" : "Merged"}: ${listed(names, "and")}.`,
    mergedSome: (names, rest, also) => `${also ? "Also merged" : "Merged"}: ${names.join(", ")}, and ${rest} more, all on screen.`,
    mergedOnScreen: (n) => `${count(n, "project", "projects")} merged, all on screen.`,
    finishedNames: (names, also) => `${also ? "Also finished tasks" : "Finished tasks"}: ${listed(names, "and")}.`,
    finishedTotal: (n, also) => (also ? `${n} more finished ${n === 1 ? "task" : "tasks"}.` : `${count(n, "finished task", "finished tasks")}, all on screen.`),
    partialStart: "I can't read everything yet.",
    partialFrom: "From the task records:",
    partialEnd: "I'll tell you the rest.",
    partialNone: (name) => `I can't read everything yet, and the task records show nothing new for ${name}. I'll keep looking.`,
    partialUnread: (name) => `I can't read everything yet, and I couldn't read the task records for ${name}. I'll keep looking.`,
    line: (name, parts) => `${name}: ${parts}`,
    sep: "; ",
    bar: { merged: "merged", finished: "finished", running: "running", waiting: "waiting for you" },
    unreadLine: (names) => `Not read: ${names.join(", ")}`,
  },
  fr: {
    and: "et",
    period: { today: "aujourd'hui", yesterday: "hier", week: "ces 7 derniers jours", recent: "ces dernières 24 heures" },
    nothing: (when) => `Rien n'a été fusionné ni terminé ${when}.`,
    unread: (names) => `Je n'ai pas pu lire ${listed(names, "et")}.`,
    unreadCount: (n) => `Je n'ai pas pu lire ${count(n, "projet", "projets")}.`,
    merged: (name, title, more) => `${name} a fusionné ${title}${more ? `, et ${count(more, "autre", "autres")}` : ""}.`,
    mergedCount: (name, n) => `${name} a fusionné ${count(n, "élément", "éléments")}.`,
    finished: (name, title, more) => `${name} a terminé ${title}${more ? `, et ${count(more, "autre", "autres")}` : ""}.`,
    finishedCount: (name, n) => `${name} a terminé ${count(n, "tâche", "tâches")}.`,
    running: (name, title) => (title ? `${name} travaille sur ${title}.` : `${name} a une tâche en cours.`),
    waiting: (name, title) => (title ? `${name} attend ta réponse sur ${title}.` : `${name} attend ta réponse.`),
    mergedNames: (names, also) => `${also ? "Aussi fusionné" : "Fusionné"} : ${listed(names, "et")}.`,
    mergedSome: (names, rest, also) => `${also ? "Aussi fusionné" : "Fusionné"} : ${names.join(", ")}, et ${count(rest, "autre", "autres")}, tout est à l'écran.`,
    mergedOnScreen: (n) => `${count(n, "projet a fusionné", "projets ont fusionné")}, tout est à l'écran.`,
    finishedNames: (names, also) => `${also ? "Tâches aussi terminées" : "Tâches terminées"} : ${listed(names, "et")}.`,
    finishedTotal: (n, also) => (also ? count(n, "autre tâche terminée.", "autres tâches terminées.") : `${count(n, "tâche terminée", "tâches terminées")}, tout est à l'écran.`),
    partialStart: "Je ne peux pas encore tout lire.",
    partialFrom: "D'après les tâches :",
    partialEnd: "Je te dis la suite.",
    partialNone: (name) => `Je ne peux pas encore tout lire, et les tâches ne montrent rien de nouveau pour ${name}. Je continue à chercher.`,
    partialUnread: (name) => `Je ne peux pas encore tout lire, et je n'ai pas pu lire les tâches de ${name}. Je continue à chercher.`,
    line: (name, parts) => `${name} : ${parts}`,
    sep: " ; ",
    bar: { merged: "fusionné", finished: "terminé", running: "en cours", waiting: "attend ta réponse" },
    unreadLine: (names) => `Pas lu : ${names.join(", ")}`,
  },
};

const wordsFor = (language) => (language === "fr" ? WORDS.fr : WORDS.en);
const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).replace(/\s+\S*$/, "")}…`);
const join = (...parts) => parts.filter(Boolean).join(" ");

/** A title as it may be said; "" when nothing of it is left. */
const spoken = (title, max = TITLE_MAX) => cut(withoutRefs(title ?? "").trim().replace(/[\s.!?;:,]+$/, ""), max);

/** One sentence about `titles` of a project, within `room`; names and a count when there is no title to say. */
function sentence(t, kind, name, titles, room = ROOM) {
  const title = spoken(titles[0]);
  if (kind === "running" || kind === "waiting") {
    const bare = t[kind](name, "");
    return title ? t[kind](name, cut(title, Math.max(0, room - t[kind](name, "x").length))) : bare;
  }
  if (!title) return t[`${kind}Count`](name, titles.length);
  const fits = room - t[kind](name, "", titles.length - 1).length;
  return fits < 12 ? t[`${kind}Count`](name, titles.length) : t[kind](name, cut(title, fits), titles.length - 1);
}

/** The spoken answer about all projects: merged ones first, then finished ones, then those that couldn't be read. */
function compose(t, rows, unreadNames, label, room) {
  let unread = unreadNames.length ? t.unread(unreadNames) : "";
  if (unread.length > NAMES_MAX) unread = t.unreadCount(unreadNames.length);
  if (!rows.length) {
    if (!unread) return t.nothing(t.period[label]);
    // a project that wasn't read is never taken for a quiet one
    const all = join(t.nothing(t.period[label]), unread);
    return all.length <= room ? all : unread;
  }
  const merged = rows.filter((r) => r.merged.length);
  const done = rows.filter((r) => !r.merged.length);
  const tasks = done.reduce((n, r) => n + r.finished.length, 0);
  const left = room - (unread ? unread.length + 1 : 0);
  const reserve = done.length ? t.finishedTotal(tasks, merged.length > 0) : "";
  const fits = (...parts) => join(...parts, reserve).length <= left;

  let said = "";
  if (merged.length) {
    const details = merged.map((r) => sentence(t, "merged", r.name, r.merged));
    const names = merged.map((r) => r.name);
    for (let k = merged.length; k >= 0 && !said; k--) {
      const tried = join(...details.slice(0, k), k < merged.length && t.mergedNames(names.slice(k), k > 0));
      if (fits(tried)) said = tried;
    }
    for (let m = merged.length - 1; m > 0 && !said; m--) {
      const tried = t.mergedSome(names.slice(0, m), merged.length - m, false);
      if (fits(tried)) said = tried;
    }
    said ||= t.mergedOnScreen(merged.length);
  }
  if (done.length) {
    const also = merged.length > 0;
    const options = [join(...done.map((r) => sentence(t, "finished", r.name, r.finished))), t.finishedNames(done.map((r) => r.name), also)];
    said = join(said, options.find((o) => join(said, o).length <= left) ?? t.finishedTotal(tasks, also));
  }
  return join(said, unread);
}

/** The bar's line for a project: every title that fits in `max`, then how many more. */
function barLine(t, row, max) {
  const parts = [];
  for (const kind of ["merged", "finished", "running", "waiting"]) {
    const titles = row[kind];
    if (!titles.length) continue;
    const named = titles.filter(Boolean);
    parts.push({ label: t.bar[kind], titles: named, total: titles.length });
  }
  const write = (shown) => t.line(row.name, parts.map((p, i) => {
    const more = p.total - shown[i];
    const titles = p.titles.slice(0, shown[i]).join(", ");
    return join(p.label, titles, more ? (shown[i] ? `+${more}` : `${more}`) : "");
  }).join(t.sep));
  const shown = parts.map(() => 0);
  for (let grown = true; grown;) {
    grown = false;
    for (const [i, p] of parts.entries()) {
      if (shown[i] >= p.titles.length) continue;
      shown[i]++;
      if (write(shown).length <= max) grown = true;
      else shown[i]--;
    }
  }
  // not even one title fits: the first one is shown cut
  const first = shown.every((n) => n === 0) && parts[0]?.titles[0];
  if (first) {
    const room = max - write(shown).length - 1;
    if (room > 8) return write(shown).replace(parts[0].label, `${parts[0].label} ${cut(first, room)}`);
  }
  return cut(write(shown), max);
}

/** A line per project, all of them within `max` characters. */
function barLines(t, rows, unreadNames, max) {
  const extra = unreadNames.length ? cut(t.unreadLine(unreadNames), Math.floor(max / 3)) : "";
  const room = max - (extra ? extra.length + 1 : 0);
  const each = Math.floor((room - rows.length + 1) / Math.max(1, rows.length));
  return [...rows.map((r) => barLine(t, r, each)), extra].filter(Boolean).join("\n");
}

/** What `moved` found, as `say` (at most `room`), `full` for the bar, and `names`: `say` without titles, for when they can't be translated. */
export function sayMoved({ rows, unreadNames = [], unread = [], label }, { language = "en", room = ROOM } = {}) {
  const t = wordsFor(language);
  const names = unreadNames.length ? unreadNames : unread;
  const bare = rows.map((r) => ({ ...r, merged: r.merged.map(() => ""), finished: r.finished.map(() => "") }));
  const say = compose(t, rows, names, label, room);
  return { say, full: rows.length ? barLines(t, rows, names, BAR_MAX) : say, names: compose(t, bare, names, label, room) };
}

/** The partial answer about one project, from `one`'s row. */
export function sayPartial(row, { name, language = "en", room = ROOM }) {
  const t = wordsFor(language);
  if (!row || row.unread) {
    const say = row ? t.partialUnread(name) : t.partialNone(name);
    return { say, full: say, names: say };
  }
  const kind = ["merged", "finished", "running", "waiting"].find((k) => row[k].length);
  const frame = (middle) => join(t.partialStart, t.partialFrom, middle, t.partialEnd);
  const middle = (titles) => sentence(t, kind, name, titles, room - frame("").length - 1);
  const say = frame(middle(row[kind]));
  const bar = barLine(t, { ...row, name }, BAR_MAX - frame("").length - 2);
  return { say, full: [join(t.partialStart, t.partialFrom), bar, t.partialEnd].join("\n"), names: frame(middle(row[kind].map(() => ""))) };
}
