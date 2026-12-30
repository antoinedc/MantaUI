// The list of asks behind side chats: `asks:list`, `asks:find` and `asks:seen` (wire types src/shared/askTypes.ts). Made on every read from the
// ask record and the box's own facts: no model call, no transcript.
import { RequestError, refuse } from "../requests/errors.mjs";
import { NOW_MAX, isWaiting, textProblem } from "./text.mjs";

const LIST_MAX = 200;
const FILED_MAX = 200;
const OUTCOME_MAX = 200;
const FOLDER_KEPT_MS = 5 * 60 * 1000;
const GAVE_UP = "Manta couldn't get this going. Continue it or drop it?";
const UNFINISHED = new Set(["failed", "stopped", "paused"]);

/** `text` when it can be shown to the user as it is: short, plain, and naming none of `agents`. Else null. */
function plainText(text, agents, max = NOW_MAX) {
  if (textProblem(text, max)) return null;
  const lower = text.toLowerCase();
  const named = agents.some((name) => new RegExp(`(?<![\\p{L}\\p{N}])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(lower));
  return named ? null : text.trim();
}

/** One run as a folded step: what it is, then its outcome. */
function runLine(job, said, agents, carried) {
  const what = plainText(said, agents) ?? "A step of the work";
  if (job.status === "running") return what;
  if (job.status === "queued") return `${what}: waiting to start`;
  if (job.status === "failed") return `${what}: didn't finish${carried ? ", the chat carried on" : ""}`;
  if (job.status === "done") return `${what}: ${plainText(job.resultLine, agents, OUTCOME_MAX) ?? "done"}`;
  return `${what}: ${job.status}${carried ? ", the chat carried on" : ""}`; // paused, stopped
}

const endedAt = (job) => job.finishedAt ?? job.createdAt ?? 0;

/**
 * `runs` to `runningSessions` are the box facts the list is made from.
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createAskStore>} deps.store
 * @param {(project: string) => Promise<boolean>} deps.lineEnabled
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 * @param {() => Promise<object[]>} deps.runs  the run records; throws when they can't be read
 * @param {(id: string) => Promise<object|null>} deps.card  one stored question card
 * @param {() => Promise<object[]>} [deps.openCards]  every card that waits for the user (taskQuestions `listOpen`); throws when they can't be read
 * @param {(sessionID: string) => boolean} [deps.hidden]  a conversation no user can open (the tracker's)
 * @param {(sessionID: string) => string} deps.liveSession  where a conversation is now, after handoffs
 * @param {(sessionID: string) => object|null} deps.askOfSession  the ask a conversation is the working one of, through handoffs and merges
 * @param {(sessionID: string) => Promise<{state: string, session?: {directory?: string}}>} deps.readSession
 * @param {() => Iterable<string>} [deps.runningSessions]  the conversations running a turn now
 * @param {() => Map<string, object[]>} [deps.held]  ask id → the tracker's questions on its items (questions.mjs `heldByAsk`)
 * @param {(sessionID: string) => Promise<boolean|null>} [deps.inBackground]  a command or subagent of the conversation still running
 * @param {(sessionID: string, at: number) => Promise<boolean|null>} [deps.completedSince]  a turn of it ended well after `at`
 * @param {(project: string) => object[] | Promise<object[]>} [deps.finishes]  the finish sentences of the last 7 days, passed through
 */
export function createAsksRead({
  store, lineEnabled, publish, runs, card, liveSession, askOfSession, readSession, runningSessions = () => [], inBackground = async () => false, completedSince = async () => false, finishes = () => [],
  held = () => new Map(), openCards = async () => [], hidden = () => false, now = Date.now,
}) {
  const sessionsKept = new Map(); // session -> {cwd, title, at}; the app reads the list on every change

  async function sessionOf(sessionID) {
    const kept = sessionsKept.get(sessionID);
    if (kept && now() - kept.at < FOLDER_KEPT_MS) return kept;
    const { session } = await readSession(sessionID);
    const read = { cwd: session?.directory || null, title: session?.title || null, at: now() };
    if (read.cwd) sessionsKept.set(sessionID, read);
    return read;
  }
  const folderOf = async (sessionID) => (await sessionOf(sessionID)).cwd;

  const withMerged = (a) => [a, ...store.mergedInto(a.id).flatMap(withMerged)];

  /** For a line done on the spot (no conversation of its own): the message of the main conversation that opened it. */
  const openedAt = (ask, family) =>
    ask.work_session ? null : (ask.opened_message ?? family.flatMap((a) => store.messagesOf(a.id)).filter((m) => m.how === "opened").sort((x, y) => x.at - y.at)[0]?.message_id);

  /** Everything the record holds about one ask, the asks merged into it included. */
  function gather(ask, jobs) {
    const family = withMerged(ask);
    const links = family.flatMap((a) => store.linksOfAsk(a.id));
    const mine = links
      .filter((l) => l.kind === "run")
      .map((l) => ({ job: jobs.get(l.ref), said: l.now_text, at: l.at }))
      .filter((r) => r.job && !r.job.supersededBy)
      .sort((x, y) => x.job.createdAt - y.job.createdAt);
    return { ask, family, cards: links.filter((l) => l.kind === "card"), mine };
  }

  async function openQuestion(cards) {
    for (const l of [...cards].sort((x, y) => x.at - y.at)) {
      const q = await card(l.ref);
      if (q?.state === "open") return { id: l.ref, text: q.questions?.[0]?.question ?? "" };
    }
    return null;
  }

  /** Did the conversation that got this run's result complete a turn after it? null: couldn't tell. */
  async function carriedOn(job) {
    if (!UNFINISHED.has(job.status) || job.completionDelivery !== "delivered") return false;
    return completedSince(liveSession(job.parentSessionID), job.finishedAt);
  }

  async function view({ ask, mine, cards, family }, busy, heldBy) {
    const waits = heldBy.get(ask.id) ?? []; // (none for a dropped ask)
    const card = ask.state === "dropped" ? null : await openQuestion(cards);
    const question = card ?? (waits.length ? { id: waits[0].itemId, text: waits[0].question || waits[0].title, held: true } : null);
    const work = ask.work_session ? liveSession(ask.work_session) : null;
    let running = busy.has(work) || mine.some((r) => r.job.status === "running");
    // Between turns the conversation may still wait for a command or subagent of its own.
    const background = !running && work && ask.state === "open" ? await inBackground(work) : false;
    running ||= background === true;
    const queued = mine.some((r) => r.job.status === "queued");
    const last = [...mine].sort((x, y) => endedAt(x.job) - endedAt(y.job)).at(-1)?.job;
    const carried = new Map(await Promise.all(mine.map(async (r) => [r.job.id, await carriedOn(r.job)])));

    let state;
    if (question) state = "needs";
    else if (ask.state === "dropped" || (ask.state === "done" && ask.seen_at !== null)) state = "earlier";
    else if (ask.state === "done") state = "done";
    else if (running) state = "running";
    else if (ask.needs_text) state = "needs";
    else if (isWaiting(ask, now())) state = "waiting";
    // (what couldn't be read is never "didn't finish")
    else if (!queued && UNFINISHED.has(last?.status) && background === false && carried.get(last.id) === false) state = "stopped";
    else if (!queued && ask.gave_up) state = "needs";
    else state = "waiting";

    const agents = [...new Set(mine.map((r) => r.job.agentName).filter(Boolean))];
    // The newest sub-line fit to show: the ask's own, or what one of its runs started with.
    const sub = [{ text: ask.now_text, at: ask.now_at }, ...mine.map((r) => ({ text: r.said, at: r.at }))]
      .sort((x, y) => (y.at ?? 0) - (x.at ?? 0))
      .map((s) => plainText(s.text, agents))
      .find(Boolean);

    // Its own note still says how it stands, unless a run ended or a wait was stated after it.
    const note = ask.now_at > Math.max(ask.wait_at ?? 0, ...mine.map((r) => endedAt(r.job))) ? plainText(ask.now_text, agents) : null;

    let line;
    if (question) line = plainText(question.text, agents) ?? "Waiting for your answer";
    else if (ask.state === "dropped") line = "Dropped";
    else if (ask.state === "done") line = plainText(ask.result, agents) ?? "Finished";
    else if (running) line = sub ?? "Working on it";
    else if (ask.needs_text) line = plainText(ask.needs_text, agents) ?? "Waiting for you";
    else if (isWaiting(ask, now())) line = plainText(ask.wait_text, agents) ?? "Waiting";
    else if (state === "needs") line = GAVE_UP;
    else if (state === "stopped") line = sub ?? "It didn't finish";
    else if (queued) line = sub ?? "Waiting to start";
    else line = note ?? "Manta is picking this up"; // nothing says why it doesn't move: the sweep asks (work.mjs)

    const messageId = openedAt(ask, family);

    return {
      id: ask.id,
      title: ask.title,
      state,
      line,
      ...(ask.state === "dropped" ? { dropped: true } : {}),
      ...(ask.result ? { result: ask.result } : {}),
      ...(ask.link ? { link: ask.link } : {}),
      movedAt: Math.max(ask.updated_at, ...mine.map((r) => endedAt(r.job))),
      ...(question ? { question } : {}),
      ...(waits.length ? { held: waits.map((w) => w.itemId) } : {}),
      ...(state === "waiting" && isWaiting(ask, now()) && ask.wait_until ? { until: ask.wait_until } : {}),
      seen: ask.seen_at !== null,
      open: { sessionId: work ?? liveSession(ask.home_session), ...(messageId ? { messageId } : {}) },
      runs: mine.map((r) => ({
        id: r.job.id,
        ...(r.job.childSessionID ? { sessionId: r.job.childSessionID } : {}),
        line: runLine(r.job, r.said, agents, carried.get(r.job.id) === true),
        state: r.job.status,
      })),
    };
  }

  /**
   * The project's open cards that none of the listed lines shows (a dropped line shows none), so that each waits under Needs you once.
   * A card's project is the one stored on it.
   */
  async function looseCards(project, gathered) {
    const lines = gathered.filter((g) => g.ask.state !== "dropped");
    const shown = new Set(lines.flatMap((g) => g.cards.map((l) => l.ref)));
    const open = (await openCards()).filter((q) => q.project === project && !shown.has(q.id));
    return Promise.all(open.sort((a, b) => b.askedAt - a.askedAt).map(async (q) => {
      const sessionId = q.parentSessionID;
      // a line's own conversation has no window: it is opened as the line
      const ask = askOfSession(sessionId);
      const line = ask?.work_session && liveSession(ask.work_session) === sessionId && gathered.some((g) => g.ask.id === ask.id) ? ask.id : null;
      return {
        id: q.id,
        title: (q.rootJobId ? q.taskName : (await sessionOf(sessionId)).title || q.taskName) || q.agentName,
        line: plainText(q.questions?.[0]?.question, []) ?? "Waiting for your answer",
        movedAt: q.askedAt,
        open: hidden(sessionId) ? {} : { sessionId, ...(line ? { ask: line } : {}) },
      };
    }));
  }

  /** Runs of the project's conversations that no ask holds. A run record names no project, so it is told from who started it. */
  function untiedRuns(project, gathered, records) {
    if (!gathered.length) return 0;
    const family = gathered.flatMap((g) => g.family);
    // Nothing from before the project had a line is counted.
    const since = Math.min(...family.map((a) => a.created_at));
    const conversations = new Set();
    const add = (sid) => sid && conversations.add(sid).add(liveSession(sid));
    for (const a of family) {
      add(a.home_session);
      add(a.work_session);
      for (const m of store.messagesOf(a.id)) add(m.session_id);
    }
    let waiting = records.filter((j) => !j.project?.slug || j.project.slug === project);
    const theirs = [];
    for (let found = true; found;) {
      const next = waiting.filter((j) => conversations.has(j.parentSessionID));
      found = next.length > 0;
      for (const j of next) add(j.childSessionID);
      theirs.push(...next);
      waiting = waiting.filter((j) => !next.includes(j));
    }
    return theirs.filter((j) => !j.supersededBy && j.createdAt >= since && !store.link("run", j.id)?.ask_id).length;
  }

  return {
    async list(project) {
      if (!(await lineEnabled(project))) return { enabled: false };
      const records = (await runs()) ?? [];
      const jobs = new Map(records.map((j) => [j.id, j]));
      // An open line never drops off the list, however long ago it moved.
      const asks = new Map([...store.openAsks(project, -1), ...store.recentAsks(project, LIST_MAX)].map((a) => [a.id, a]));
      const gathered = [...asks.values()].map((a) => gather(a, jobs));
      const busy = new Set(runningSessions());
      const heldBy = held();
      const views = await Promise.all(gathered.map((g) => view(g, busy, heldBy)));

      const sessions = [...new Set(views.map((v) => v.open.sessionId))];
      const cwds = new Map(await Promise.all(sessions.map(async (sid) => [sid, await folderOf(sid)])));
      // A conversation that is gone: the project's folder, from another of its conversations.
      let spare = [...cwds.values()].find(Boolean);
      if (!spare && views.length) {
        for (const g of gathered) if ((spare = await folderOf(liveSession(g.ask.home_session)))) break;
      }
      for (const v of views) {
        const cwd = cwds.get(v.open.sessionId) ?? spare;
        if (!cwd) throw new RequestError("unavailable", "Couldn't open the conversations of this list. Try again", 503);
        v.open.cwd = cwd;
      }

      return {
        enabled: true,
        asks: views.sort((a, b) => b.movedAt - a.movedAt),
        cards: await looseCards(project, gathered),
        untied: untiedRuns(project, gathered, records),
        filed: store.filed(project, FILED_MAX),
        finishes: await finishes(project),
      };
    },

    /** The line a conversation or a question (a card, or a work item with a question held on it) belongs to, or null. */
    async find({ sessionId, question }) {
      let ask;
      if (question) {
        const askId = store.link("card", question)?.ask_id ?? [...held()].find(([, waits]) => waits.some((w) => w.itemId === question))?.[0];
        ask = askId ? store.survivor(askId) : null;
      } else ask = askOfSession(sessionId);
      if (!ask || !(await lineEnabled(ask.project_slug))) return null;
      const messageId = openedAt(ask, withMerged(ask));
      return { project: ask.project_slug, ask: ask.id, title: ask.title, ...(messageId ? { messageId } : {}) };
    },

    async seen(askId) {
      const a = store.survivor(askId);
      if (!a || !(await lineEnabled(a.project_slug))) refuse("not_found", "That line no longer exists.", 404);
      // Only a finished line can be seen finished, and the first time counts.
      if (a.state !== "open" && a.seen_at === null) {
        store.mark(a.id, { seen_at: now() });
        publish({ kind: "asks.changed", payload: { project: a.project_slug } });
      }
      return { ok: true };
    },
  };
}
