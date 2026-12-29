// Ties for lines led by a main conversation (spec 2026-12-28-lines-sort-themselves §2.1, §2.2). A task, card, delivery or merge made there
// names no line, so it is tied by the facts around it. Only rows that hold no line are filled and an existing tie is never changed. A
// missing tie is better than a wrong one: unless exactly one line is certain, there is none. No model call.
import { replyInputs } from "../chatCommandRules.mjs";
import { replyMessages } from "./engine.mjs";
import { partLeft, readingOf } from "./work.mjs";

const TIMELINE_PAGES = 5;
const PAGE = 200; // records in one page of the timeline

/** The box's posts that never start a reply: a note from a line, a line's finish, a topic's outcome, a spoken-message note. */
const quiet = ({ metadata: m }) => !!(m?.askNote || m?.askDone || m?.manta?.kind === "topic-outcome" || m?.source === "spoken");

const endsReply = (r) => r.type === "idle" || (r.type === "assistant" && r.finish && r.finish !== "tool-calls");

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Does `text` hold `word` with no letter, digit, `_` or `-` right before or after it? */
const holds = (text, word) => new RegExp(`(?<![\\p{L}\\p{N}_-])${literal(word)}(?![\\p{L}\\p{N}_-])`, "u").test(text);

/**
 * Is a new task the same work as `earlier` (the `item_run` row of a task already on the line)? `next`: its row, if the
 * box has one. `job`: its job record, if still kept. Only the brief Manta wrote is read: the box adds recent chat to the stored prompt.
 */
function sameWork(earlier, next, job) {
  if (next?.item_id && next.item_id === earlier.item_id) return true;
  if (!job) return false;
  const { branch, code_version: commit, session_id: session } = earlier;
  const base = job.branchedFrom;
  if (branch && base?.source === "explicit" && (base.ref === branch || base.ref === `origin/${branch}`)) return true;
  const brief = job.taskBrief ?? job.prompt ?? "";
  // a branch that is one plain word is also just a word of the brief
  if (branch && /[-/_\d]/.test(branch) && holds(brief, branch)) return true;
  if (commit && (brief.match(/\b[0-9a-f]{7,40}\b/g) ?? []).some((hex) => commit.startsWith(hex))) return true;
  return holds(brief, earlier.job_id) || (!!session && holds(brief, session));
}

/**
 * The reply that was being made at `at`: the user messages it answers and the posted messages that started it. Null: none was, or its
 * start can't be seen, so what it answers isn't all here.
 */
function replyAt(records, at) {
  const index = records.findLastIndex((r) => r.type === "assistant" && r.time?.created <= at);
  if (index < 0 || records.slice(index + 1).some((r) => r.type === "idle" && r.time?.created <= at)) return null;
  const upTo = records.slice(0, index + 1);
  // More than a page may be only the newest part of the conversation: then the end of the reply before this one must be in it.
  if (records.length >= PAGE && !upTo.slice(0, -1).some(endsReply)) return null;
  const firstId = replyMessages(upTo).at(-1);
  const started = [];
  for (let i = upTo.findIndex((r) => r.id === firstId) - 1; i >= 0; i--) {
    if (upTo[i].type === "idle" || upTo[i].type === "assistant") break;
    if (upTo[i].type === "synthetic" && !quiet(upTo[i])) started.push(upTo[i]);
  }
  return { inputs: replyInputs(upTo), started };
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createAskStore>} deps.store
 * @param {() => Promise<string[]>} deps.lineProjects  the projects with side chats on
 * @param {(sessionID: string, opts: object) => Promise<object[]>} deps.timeline  the newest raw records, oldest first
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 * @param {(sessionID: string) => object|null} deps.askOfSession  the line a conversation is the working one of
 * @param {() => Promise<object[]>} deps.runs  the job records, unstripped
 */
export function createTies({ store, lineProjects, timeline, publish, askOfSession, runs }) {
  /** The lines among these ask ids, each once, in the projects with side chats on. */
  const lines = (ids, on) => [...new Set(ids.map((id) => (id ? store.survivor(id) : null)).filter((a) => a && on.includes(a.project_slug)).map((a) => a.id))];
  const ofRuns = (jobIds, on) => lines(jobIds.map((id) => store.link("run", id)?.ask_id), on);

  /** A merge's own facts: the tasks that left its commit, else those on its branch. Null: the box knows no task for it. */
  function byMergedWork(row, on) {
    const { project, branch } = JSON.parse(row.wanted);
    // Without its project, whether a task is known for it can't be told.
    if (!project) return { found: [] };
    const sha = row.ref.slice(row.ref.lastIndexOf("@") + 1);
    const committed = store.runsOfCommit(sha, project);
    if (committed.length) return { found: ofRuns(committed, on), how: "commit" };
    const onBranch = branch ? store.runsOfBranch(project, branch) : [];
    return onBranch.length ? { found: ofRuns(onBranch, on), how: "branch" } : null;
  }

  /** What a line's own conversation merges is that line's. */
  function byWork(row, on) {
    const found = lines([askOfSession(row.from_session)?.id], on);
    return found.length ? { found, how: "work" } : null;
  }

  /**
   * May this message still be about a second line? It is being read; its reading failed, or it was never read, and nobody has filed or
   * closed it; or the reader left a part of it, other than a plain remark, that nobody has taken or closed.
   */
  function unsettled(messageId) {
    const { state, decided } = readingOf(store, messageId);
    if (state === "pending") return true;
    if (state === "failed" || state === "none") return !store.decisions(messageId).length;
    return state === "done" && partLeft(store, messageId, decided, (p) => p.kind !== "remark");
  }

  /**
   * The lines of the messages a reply answers and of the task results that started it, counted together. Every post that started it must
   * lead to a line: what one without a known line set off may be about any. For a question card only, a pick-up leads to the lines it names.
   */
  function byReply(reply, on, kind) {
    const ids = reply.inputs.map((m) => m.id);
    if (ids.some(unsettled)) return { found: [] };
    const answered = lines(ids.flatMap((id) => store.tiedTo(id)), on);
    const started = reply.started.map(({ metadata }) => {
      const m = metadata?.manta;
      return kind === "card" && m?.kind === "pick-up" ? lines(m.lines ?? [], on) : ofRuns([m?.jobId].filter(Boolean), on);
    });
    if (started.some((found) => !found.length)) return { found: [] };
    return { found: [...new Set([...answered, ...started.flat()])], how: answered.length ? "message" : "result" };
  }

  /** The tasks on a line, with those of the lines merged into it. */
  const tasksOn = (askId) => [
    ...store.linksOfAsk(askId).filter((l) => l.kind === "run").map((l) => l.ref),
    ...store.mergedInto(askId).flatMap((a) => tasksOn(a.id)),
  ];

  /**
   * A line that only task results back was itself inferred, and a main conversation often reads one result and starts other work. So it
   * carries only to the same work: a task recognisably the same as one already on that line (not only the starting one: a review often
   * leaves no commit, and its fix names the build's); an item whose own tasks are on that line, and no other. A card, delivery or merge starts no task, so a wrong one stays one record.
   */
  function carries(row, hit, on, jobs) {
    if (row.kind === "run") {
      const next = store.runWork(row.ref);
      const job = jobs.find((j) => j.id === row.ref);
      return tasksOn(hit.found[0]).some((id) => {
        const earlier = store.runWork(id);
        return !!earlier && sameWork(earlier, next, job);
      });
    }
    if (row.kind !== "item") return true;
    const own = ofRuns(store.runsOfItem(row.ref), on);
    return own.length === 1 && own[0] === hit.found[0];
  }

  /** May this row take this line? Only of its own project; and a run or item never takes an ask that has ended. */
  function takes(row, askId) {
    const a = store.ask(askId);
    const projectOf = { merge: () => JSON.parse(row.wanted).project, run: () => store.runProject(row.ref), item: () => store.itemProject(row.ref) };
    const project = projectOf[row.kind]?.();
    if (project && a.project_slug !== project) return false;
    return a.state === "open" || (row.kind !== "run" && row.kind !== "item");
  }

  /** Ties what this conversation made and no line holds yet. Safe to repeat. Answers `[{kind, ref, ask, how}]`. */
  async function tieLoose(sessionID) {
    // A row waiting for a title it named takes that line when it opens (engine.mjs), no other.
    const loose = () => store.unfilled(sessionID).filter((l) => l.how !== "waiting");
    if (!loose().length) return [];
    const on = await lineProjects();
    if (!on.length) return [];
    const records = await timeline(sessionID, { maxPages: TIMELINE_PAGES, limit: PAGE });
    // (read outside the transaction, and only when a task's result may have started the reply that launched a task)
    const jobs = loose().some((row) => row.kind === "run" && replyAt(records, row.at)?.started.length) ? await runs() : [];
    const tied = [];
    const rank = { run: 0, item: 1, merge: 3 };
    store.tx(() => {
      // tasks first: an item and a merge are tied through them
      for (const row of loose().sort((x, y) => (rank[x.kind] ?? 2) - (rank[y.kind] ?? 2) || x.at - y.at)) {
        // a merge of a known task goes by that task or not at all
        let hit = row.kind === "merge" ? (byMergedWork(row, on) ?? byWork(row, on)) : null;
        if (!hit) {
          const reply = replyAt(records, row.at);
          if (reply) hit = byReply(reply, on, row.kind);
        }
        if (hit?.found.length !== 1 || !takes(row, hit.found[0])) continue;
        if (hit.how === "result" && !carries(row, hit, on, jobs)) continue;
        store.fill(row.kind, row.ref, hit.found[0], hit.how);
        tied.push({ kind: row.kind, ref: row.ref, ask: hit.found[0], how: hit.how });
      }
    });
    for (const project of new Set(tied.map((t) => store.ask(t.ask).project_slug))) publish({ kind: "asks.changed", payload: { project } });
    return tied;
  }

  /**
   * Manta learned that a pull request merged: a lasting record of it, then its tie. `sessionID` and `at`: the conversation that asked for
   * the merge, and when. Safe to repeat: the pull request and commit are the record's key.
   */
  async function onMerged({ project, repo, number, sha, base, branch, sessionID, at }) {
    const on = await lineProjects();
    if (project ? !on.includes(project) : !on.length) return;
    store.putLink({ kind: "merge", ref: `${repo}#${number}@${sha}`, askId: "", fromSession: sessionID, how: "none", wanted: JSON.stringify({ project, branch, base }), at });
    await tieLoose(sessionID);
    return store.link("merge", `${repo}#${number}@${sha}`)?.ask_id || null;
  }

  return { tieLoose, onMerged };
}
