// Ties for lines led by a main conversation (spec 2026-12-28-lines-sort-themselves §2.1, §2.2). A task, card, delivery or merge made there
// names no line, so it is tied by the facts around it. Only rows that hold no line are filled: an existing tie is never changed, and two
// possible lines mean no tie. No model call.
import { replyInputs } from "../chatCommandRules.mjs";
import { replyMessages } from "./engine.mjs";

const TIMELINE_PAGES = 5;

/** The reply that was being made at `at`: the user messages it answers and the posted messages that started it. Null: none was. */
function replyAt(records, at) {
  const index = records.findLastIndex((r) => r.type === "assistant" && r.time?.created <= at);
  if (index < 0 || records.slice(index + 1).some((r) => r.type === "idle" && r.time?.created <= at)) return null;
  const upTo = records.slice(0, index + 1);
  const firstId = replyMessages(upTo).at(-1);
  const started = [];
  for (let i = upTo.findIndex((r) => r.id === firstId) - 1; i >= 0; i--) {
    if (upTo[i].type === "idle" || upTo[i].type === "assistant") break;
    if (upTo[i].type === "synthetic") started.push(upTo[i]);
  }
  return { inputs: replyInputs(upTo), started };
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createAskStore>} deps.store
 * @param {() => Promise<string[]>} deps.lineProjects  the projects with side chats on
 * @param {(sessionID: string, opts: object) => Promise<object[]>} deps.timeline  the newest raw records, oldest first
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 */
export function createTies({ store, lineProjects, timeline, publish }) {
  /** The lines among these ask ids, each once, in the projects with side chats on. */
  const lines = (ids, on) => [...new Set(ids.map((id) => (id ? store.survivor(id) : null)).filter((a) => a && on.includes(a.project_slug)).map((a) => a.id))];
  const ofRuns = (jobIds, on) => lines(jobIds.map((id) => store.link("run", id)?.ask_id), on);

  /** A merge's own facts: the tasks that left its commit, else those on its branch. */
  function byMergedWork(row, on) {
    const { project, branch } = JSON.parse(row.wanted);
    const sha = row.ref.slice(row.ref.lastIndexOf("@") + 1);
    const committed = ofRuns(store.runsOfCommit(sha, project), on);
    if (committed.length) return { found: committed, how: "commit" };
    return { found: branch ? ofRuns(store.runsOfBranch(project, branch), on) : [], how: "branch" };
  }

  function byReply(reply, on) {
    const ids = reply.inputs.map((m) => m.id);
    // A message still being read may yet open a second line.
    if (ids.some((id) => store.reading(id)?.state === "pending")) return { found: [] };
    const answered = lines(ids.flatMap((id) => store.tiedTo(id)), on);
    if (answered.length) return { found: answered, how: "message" };
    return { found: ofRuns(reply.started.map((r) => r.metadata?.manta?.jobId).filter(Boolean), on), how: "result" };
  }

  /** Ties what this conversation made and no line holds yet. Safe to repeat. Answers `[{kind, ref, ask, how}]`. */
  async function tieLoose(sessionID) {
    // A row waiting for a title it named takes that line when it opens (engine.mjs), no other.
    const loose = () => store.unfilled(sessionID).filter((l) => l.how !== "waiting");
    if (!loose().length) return [];
    const on = await lineProjects();
    if (!on.length) return [];
    const records = await timeline(sessionID, { maxPages: TIMELINE_PAGES });
    const tied = [];
    store.tx(() => {
      // tasks first: a merge is tied through them
      for (const row of loose().sort((x, y) => (x.kind === "merge") - (y.kind === "merge") || x.at - y.at)) {
        let hit = row.kind === "merge" ? byMergedWork(row, on) : { found: [] };
        if (!hit.found.length) {
          const reply = replyAt(records, row.at);
          if (reply) hit = byReply(reply, on);
        }
        if (hit.found.length !== 1) continue;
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
  async function onMerged({ project, repo, number, sha, branch, sessionID, at }) {
    const on = await lineProjects();
    if (project ? !on.includes(project) : !on.length) return;
    store.putLink({ kind: "merge", ref: `${repo}#${number}@${sha}`, askId: "", fromSession: sessionID, how: "none", wanted: JSON.stringify({ project, branch }), at });
    await tieLoose(sessionID);
  }

  return { tieLoose, onMerged };
}
