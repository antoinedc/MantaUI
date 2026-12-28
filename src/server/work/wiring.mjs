// Composition of the artifact record for the box: the book on the request store's connection, the producer lookup, the recorder the file and
// page tools call, the one-time backfill and the retention pass. index.mjs only supplies the box's own readers.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { statePath } from "../../shared/paths.mjs";
import { pushArtifact } from "../outbox.mjs";
import { createArtifactBook } from "./artifactBook.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { createArtifactRecorder, turnFromMessage } from "./artifactRecorder.mjs";
import { backfillArtifacts } from "./artifactBackfill.mjs";
import { createDeliver } from "./deliver.mjs";
import { createPullArtifacts } from "./pullArtifacts.mjs";
import { createRoutineReports } from "./routineReports.mjs";
import { createPageStore, pageRoute } from "./pageStore.mjs";

/** Placing a conversation for something on screen (the artifacts panel, Needs you, notifications, the backfill) gives up after this long. */
export const OPENCODE_READ_TIMEOUT_MS = 2000;
/**
 * Each lookup `deliver`, `send_file` and `serve_page` make (the conversation's project, the producing message, its folder) waits this long: a
 * loaded box takes several seconds, and giving up refuses the delivery. `deliver` makes the three in a row and its tool waits for the answer, so
 * three of these must stay far below the 5 minutes an HTTP call gets by default (the tools set no limit of their own).
 */
export const CHAT_WAIT_TIMEOUT_MS = 15_000;

/** Run `fn(signal)`; reject if it takes longer than `ms` (and abort what it started). */
export async function withTimeout(fn, ms, what) {
  const ac = new AbortController();
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => { ac.abort(); reject(new Error(`${what} timed out after ${ms} ms`)); }, ms); });
  try { return await Promise.race([fn(ac.signal), late]); } finally { clearTimeout(timer); }
}

/**
 * Which project is this session's folder in? `null` ONLY when that is the answer: the session is gone, has no folder, or its folder is no
 * project. When the box can't tell (opencode couldn't answer, the registry isn't up) it THROWS: a caller that treated "couldn't ask" as "no
 * project" would drop the artifact (live) or mark the backfill finished too early (boot).
 */
export function createSessionPlacer({ readSession, ready, identify }) {
  return async function projectOfSession(sessionID, { signal } = {}) {
    const read = await readSession(sessionID, { signal });
    if (read?.state === "missing") return null;
    if (read?.state !== "found") throw new Error("couldn't read the session to place it");
    const directory = read.session?.directory;
    if (typeof directory !== "string" || !directory) return null;
    await ready?.();
    return (await identify(directory))?.slug ?? null;
  };
}

export const artifactBodyPath = (id) => statePath("artifacts", `${id}.md`);

/**
 * @param {{ store: { trackerHandle(): object }, getMessage: (sessionID: string, messageID: string) => Promise<object|null>,
 *   isUserAuthored: (messageID: string, o: {sessionID: string}) => boolean|Promise<boolean>,
 *   readSession: (sessionID: string, o?: {signal?: AbortSignal}) => Promise<{state: string, session?: object}>, ready?: () => Promise<unknown>, identify: (directory: string) => Promise<{slug?: string}|null>,
 *   publish: (evt: object) => void, listFiles: () => Promise<object[]>, loadPages: () => object[], pageUrl: (subdomain: string) => string|null,
 *   projectName?: (slug: string) => string, timeoutMs?: number, chatTimeoutMs?: number, baseUrl?: () => string,
 *   listMessages?: (sessionID: string, o?: object) => Promise<any[]>, pushFile?: Function,
 *   findOpenPull?: Function, findPull?: Function, mergeLevel?: Function, endedRuns?: Function }} deps
 *   `contextOf(id)` is the context text the artifact's panel shows (W5b). `baseUrl()` is the box's published address: a page's frame loads `<base>/artifact-pages/<id>` (empty: no address, the page can't be shown).
 *   `onArtifactChange(project)` is told when an artifact of a project changes (the work-modes reads' version); `onArtifactRecorded({ row, requestId, sessionId, forUser, seen })` when one was newly recorded (the pings).
 *   `onArtifactSeen({ id, source, project, payload })` is told once, when an artifact first becomes seen (a routine report's run is read then).
 *   `researchOf({ sessionID })` is the research-library entry the session's task saved (or null) and `researchEntry({ project, id })` the library's exact read of one entry and `researchUsers({ id, exceptSlug })` the agents that use it: a report from that task is marked as research and shows the entry in its panel (work/researchLink.mjs).
 *   `isRoutineRun(sessionID)` says whether a session is a routine run's own (a page it delivers belongs to the run's report, not to Ready).
 *   `listMessages` (the calling conversation's transcript) and `pushFile` (the outbox copy) are what the `deliver` tool needs; `findOpenPull` / `findPull` (the forge
 *   questions: the open PR of a branch; a PR in any state), `mergeLevel` (the user's `merge` setting) and `endedRuns` (the recent ended runs) are what the PR artifacts need (`pulls` is null without them).
 */
export function createArtifactWork({ store, getMessage, isUserAuthored, readSession, ready, identify, publish, listFiles, loadPages, pageUrl, projectName, timeoutMs = OPENCODE_READ_TIMEOUT_MS, chatTimeoutMs = CHAT_WAIT_TIMEOUT_MS, baseUrl = () => "", pageStore = createPageStore(),
  listMessages = async () => { throw new Error("no transcript reader"); }, pushFile = pushArtifact, findOpenPull = null, findPull = null, mergeLevel = null, endedRuns = null, onArtifactChange = () => {}, onArtifactRecorded = () => {}, contextOf = null, onArtifactSeen = () => {}, isRoutineRun = async () => false, researchOf = async () => null, researchEntry = null, researchUsers = null }) {
  const place = createSessionPlacer({ readSession, ready, identify });
  const placeWithin = (ms) => (sessionID) => withTimeout((signal) => place(sessionID, { signal }), ms, "placing a session");
  const projectOfSession = placeWithin(timeoutMs);
  const handle = store.trackerHandle();
  const book = createArtifactBook({
    handle, publish, projectName, bodyPath: artifactBodyPath, removeBody: (id) => rm(artifactBodyPath(id), { force: true }), onChange: onArtifactChange, onRecorded: onArtifactRecorded, contextOf, onSeen: onArtifactSeen,
    pageUrl: (pageId) => { const base = baseUrl(); return base ? `${base}${pageRoute(pageId)}` : null; }, hasPage: (pageId) => pageStore.has(pageId), removePage: (pageId) => pageStore.remove(pageId), researchEntry, researchUsers,
  });
  const runs = createRunLookup({ handle });
  const recorder = createArtifactRecorder({
    book, runs, projectOfSession: placeWithin(chatTimeoutMs),
    turnOf: ({ sessionID, messageID }) => withTimeout(async () => turnFromMessage(await getMessage(sessionID, messageID), { sessionID, isUserAuthored }), chatTimeoutMs, "reading the producing message"),
  });
  // the folder a conversation works in: `null` only when it is gone; a read that can't answer throws (the file isn't delivered from a guess)
  const sessionFolder = async (sessionID) => {
    const read = await withTimeout((signal) => readSession(sessionID, { signal }), chatTimeoutMs, "reading the session");
    if (read?.state === "missing") return null;
    if (read?.state !== "found") throw new Error("couldn't read the session");
    return typeof read.session?.directory === "string" && read.session.directory ? read.session.directory : null;
  };
  const writeBody = async (id, text) => { const path = artifactBodyPath(id); await mkdir(dirname(path), { recursive: true }); await writeFile(path, text, "utf8"); };
  const removeBody = (id) => rm(artifactBodyPath(id), { force: true });
  const deliver = createDeliver({ book, recorder, listMessages: (sid, opts) => listMessages(sid, opts), sessionFolder, pushFile, writeBody, removeBody, writePage: (pageId, html) => pageStore.write(pageId, html), removePage: (pageId) => pageStore.remove(pageId), isRoutineRun, researchOf });
  // a routine run's filed report, as a `report` artifact of its project (work modes S2)
  const routineReports = createRoutineReports({ book, runs, writeBody, removeBody });
  const pulls = findOpenPull && findPull && mergeLevel && endedRuns ? createPullArtifacts({ book, runs, findOpenPull, findPull, mergeLevel, endedRuns }) : null;
  let backfilled = false; // once it has finished (or was done on an earlier boot) the poller costs nothing
  return {
    book, runs, recorder, deliver, pulls, routineReports, projectOfSession, pageStore,
    async backfill() {
      if (backfilled) return { status: "already-done" };
      const out = await backfillArtifacts({ book, runs, listFiles, loadPages, pageUrl, projectOfSession });
      backfilled = out.status !== "deferred";
      return out;
    },
    prune: () => book.prune(),
  };
}
