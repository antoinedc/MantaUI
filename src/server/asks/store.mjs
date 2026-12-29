// The ask record's reads and writes (spec 2026-12-26-asks §2.1, 2026-12-27-asks-part-2-build §5). Its tables live in the request store's file
// (requests/store.mjs creates them); `handle` is its `trackerHandle()`. Repeated calls and replies are kept in `request_mutation`, the
// store's existing table for that. Every statement starts from an index (asksPlans in asks.test.mjs).
import { randomBytes } from "node:crypto";

export const ASK_SQL = Object.freeze({
  get: "SELECT * FROM ask WHERE id=?",
  // An ask merged into another is read through that one (`survivor`), so no list holds it.
  open: "SELECT * FROM ask WHERE project_slug=? AND state='open' AND merged_into IS NULL ORDER BY updated_at DESC LIMIT ?",
  ended: "SELECT * FROM ask WHERE project_slug=? AND state IN ('done','dropped') AND updated_at>=? AND merged_into IS NULL",
  recent: "SELECT * FROM ask WHERE project_slug=? AND merged_into IS NULL ORDER BY updated_at DESC LIMIT ?",
  byWork: "SELECT * FROM ask WHERE work_session=?",
  mergedInto: "SELECT * FROM ask WHERE merged_into=?",
  insert: "INSERT INTO ask(id,project_slug,title,state,now_text,now_at,home_session,created_at,updated_at,opening,opened_message) VALUES (?,?,?,'open',?,?,?,?,?,?,?)",
  mark: "UPDATE ask SET work_session=?,opening=?,merged_into=?,seen_at=?,opened_message=? WHERE id=?",
  messages: "SELECT * FROM ask_message WHERE ask_id=?",
  filed: "SELECT m.message_id,m.ask_id,m.how,m.at FROM ask a JOIN ask_message m ON m.ask_id=a.id WHERE a.project_slug=? AND m.how IN ('opened','added')",
  untie: "DELETE FROM ask_message WHERE message_id=? AND ask_id=?",
  reading: "SELECT * FROM ask_reading WHERE message_id=?",
  addReading: "INSERT OR IGNORE INTO ask_reading(message_id,session_id,project_slug,state,at) VALUES (?,?,?,?,?)",
  moveReading: "UPDATE ask_reading SET state=?,version=COALESCE(?,version),model=COALESCE(?,model),shown=COALESCE(?,shown),answer=COALESCE(?,answer),decided=COALESCE(?,decided),ms=COALESCE(?,ms),tokens=COALESCE(?,tokens),ended_at=? WHERE message_id=? AND state=?",
  pendingReadings: "SELECT * FROM ask_reading WHERE state='pending' AND at>=? ORDER BY at",
  leftReadings: "SELECT * FROM ask_reading WHERE state IN ('failed','done') AND at>=?",
  tiedTo: "SELECT ask_id FROM ask_message WHERE message_id=? AND ask_id<>''",
  update: "UPDATE ask SET title=?,state=?,now_text=?,now_at=?,result=?,link=?,reason=?,updated_at=?,ended_at=?,needs_text=?,wait_text=?,wait_until=?,wait_at=?,wait_ref=? WHERE id=?",
  clearFacts: "UPDATE ask SET needs_text=NULL,wait_text=NULL,wait_until=NULL,wait_at=NULL,wait_ref=NULL WHERE id=?",
  resetPicks: "UPDATE ask SET picks=NULL,picked_at=NULL,gave_up=NULL WHERE id=?",
  picked: "UPDATE ask SET picks=COALESCE(picks,0)+1,picked_at=? WHERE id=?",
  gaveUp: "UPDATE ask SET gave_up=? WHERE id=?",
  event: "INSERT INTO ask_event(ask_id,kind,data,at) VALUES (?,?,?,?)",
  reopened: "SELECT MAX(at) AS at FROM ask_event WHERE ask_id=? AND kind='state' AND json_extract(data,'$.to')='open'",
  decided: "SELECT how FROM ask_message WHERE message_id=?",
  decide: "INSERT OR IGNORE INTO ask_message(message_id,ask_id,session_id,how,at) VALUES (?,?,?,?,?)",
  undoNone: "DELETE FROM ask_message WHERE message_id=? AND ask_id='' AND how='none'",
  link: "SELECT * FROM ask_link WHERE kind=? AND ref=?",
  putLink: "INSERT INTO ask_link(kind,ref,ask_id,from_session,how,wanted,now_text,at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(kind,ref) DO UPDATE SET ask_id=excluded.ask_id,how=excluded.how WHERE ask_link.ask_id=''",
  unfilled: "SELECT * FROM ask_link WHERE from_session=? AND ask_id=''",
  fill: "UPDATE ask_link SET ask_id=?,how=? WHERE kind=? AND ref=? AND ask_id=''",
  linksOfAsk: "SELECT * FROM ask_link WHERE ask_id=?",
  itemProject: "SELECT project_slug FROM item WHERE id=?",
  runProject: "SELECT project_slug FROM item_run WHERE job_id=?",
  runsOfCommit: "SELECT job_id FROM item_run WHERE code_version=? AND project_slug=?",
  runsOfBranch: "SELECT job_id FROM item_run WHERE project_slug=? AND branch=?",
  runsOfItem: "SELECT job_id FROM item_run WHERE item_id=?",
  runWork: "SELECT job_id,item_id,branch,code_version,session_id FROM item_run WHERE job_id=?",
  recentCards: "SELECT ref,ask_id FROM ask_link WHERE kind='card' ORDER BY at DESC LIMIT 50",
  saved: "SELECT input_hash,result FROM request_mutation WHERE id=?",
  save: "INSERT INTO request_mutation(id,input_hash,result) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET input_hash=excluded.input_hash,result=excluded.result",
});

export function createAskStore({ handle, now = Date.now }) {
  const { get, all, run } = handle;
  const event = (askId, kind, data) => run(ASK_SQL.event, askId, kind, JSON.stringify(data), now());
  const ask = (id) => get(ASK_SQL.get, id) ?? null;
  const saved = (key) => {
    const row = get(ASK_SQL.saved, key);
    return row ? { hash: row.input_hash, value: JSON.parse(row.result) } : null;
  };
  const json = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
  /** Sets the columns that aren't the ask's own movement: `updated_at` stays, so reading or seeing a line never moves it. */
  function mark(id, patch) {
    const next = { ...ask(id), ...patch };
    run(ASK_SQL.mark, next.work_session, next.opening, next.merged_into, next.seen_at, next.opened_message, id);
    return ask(id);
  }
  /** The ask that stands for `id` now: itself, or the one it was merged into (however many merges ago). Null when unknown. */
  function survivor(id) {
    const passed = new Set();
    let a = ask(id);
    while (a?.merged_into && !passed.has(a.id)) {
      passed.add(a.id);
      a = ask(a.merged_into);
    }
    return a;
  }
  const resetPicks = (id) => run(ASK_SQL.resetPicks, id);
  return {
    resetPicks,
    /** One more try to get an unexplained line moving (work.mjs). Not a movement of the line. */
    picked: (id) => run(ASK_SQL.picked, now(), id),
    gaveUp: (id) => run(ASK_SQL.gaveUp, now(), id),
    tx: (fn) => handle.tx(fn),
    ask,
    mark,
    survivor,
    event,
    /** Every state, newest movement first; merged asks left out. */
    recentAsks: (project, max) => all(ASK_SQL.recent, project, max),
    asksByWorkSession: (session) => all(ASK_SQL.byWork, session),
    mergedInto: (id) => all(ASK_SQL.mergedInto, id),
    messagesOf: (askId) => all(ASK_SQL.messages, askId),
    untie: (messageId, askId) => run(ASK_SQL.untie, messageId, askId),
    /** What the last `max` messages opened or joined, oldest first, each under the ask that stands for it now. */
    filed(project, max) {
      const rows = all(ASK_SQL.filed, project).sort((a, b) => a.at - b.at);
      const newest = new Set([...new Set(rows.map((r) => r.message_id).reverse())].slice(0, max));
      const out = new Map();
      for (const r of rows) {
        if (!newest.has(r.message_id)) continue;
        const to = survivor(r.ask_id).id;
        out.set(`${r.message_id} ${to}`, { messageId: r.message_id, ask: to, how: r.how });
      }
      return [...out.values()];
    },
    reading: (messageId) => get(ASK_SQL.reading, messageId) ?? null,
    /** One row per message. False when it has one already. */
    addReading: ({ messageId, sessionId, project, state = "pending" }) => run(ASK_SQL.addReading, messageId, sessionId, project, state, now()).changes === 1,
    /**
     * Moves a reading on from `from`; false when another writer got there first, and then the caller writes nothing. Open the lines in the
     * same `tx` as this. `shown`, `answer`, `decided` and `tokens` are kept as JSON; what isn't given keeps its value.
     */
    moveReading(messageId, from, { state, version = null, model = null, shown, answer, decided, ms = null, tokens }) {
      return run(ASK_SQL.moveReading, state, version, model, json(shown), json(answer), json(decided), ms, json(tokens), state === "pending" ? null : now(), messageId, from).changes === 1;
    },
    pendingReadings: (since) => all(ASK_SQL.pendingReadings, since),
    /** Readings that ended, failed or done, newest first. */
    leftReadings: (since) => all(ASK_SQL.leftReadings, since).sort((a, b) => b.at - a.at),
    /** The asks a message is tied to. */
    tiedTo: (messageId) => all(ASK_SQL.tiedTo, messageId).map((r) => r.ask_id),
    openAsks: (project, max) => all(ASK_SQL.open, project, max),
    endedAsks: (project, since) => all(ASK_SQL.ended, project, since).sort((a, b) => b.updated_at - a.updated_at),
    create({ project, title, nowText = null, session, opening = null, openedMessage = null }) {
      const id = `ask_${randomBytes(6).toString("hex")}`;
      const at = now();
      run(ASK_SQL.insert, id, project, title, nowText, nowText ? at : null, session, at, at, opening, openedMessage);
      event(id, "title", { to: title });
      event(id, "state", { to: "open" });
      if (nowText) event(id, "now", { to: nowText });
      return ask(id);
    },
    /**
     * `patch` holds column names; a title, state or sub-line that changes is kept as an event, with its time. `run`: the run a new
     * sub-line came with, kept with it.
     */
    update(id, patch, run_) {
      const before = ask(id);
      const at = now();
      const next = { ...before, ...patch };
      const said = patch.now_text !== undefined && next.now_text !== before.now_text;
      if (patch.now_text === null && !said && Object.keys(patch).length === 1) return before;
      // `now_at`: when the sub-line was last written, also when it says the same again.
      if (said || patch.now_text != null) next.now_at = at;
      // A new sub-line or a change of state outdates what the line waited for or needed.
      const stated = !!(patch.needs_text || patch.wait_text);
      if (!stated && (patch.now_text != null || next.state !== before.state)) Object.assign(next, { needs_text: null, wait_text: null, wait_until: null, wait_at: null, wait_ref: null });
      // a wait said anew keeps no older reference
      else if (patch.wait_text && patch.wait_ref === undefined) next.wait_ref = null;
      run(ASK_SQL.update, next.title, next.state, next.now_text, next.now_at, next.result, next.link, next.reason, at, next.ended_at,
        next.needs_text, next.wait_text, next.wait_until, next.wait_at, next.wait_ref, id);
      // Tries start afresh with a stated reason, or when the line is taken up again. A bare sub-line doesn't, or a model could loop itself.
      if (stated || (next.state === "open" && before.state !== "open")) resetPicks(id);
      // A line that reopens has not been seen finished.
      if (next.state === "open" && before.state !== "open" && before.seen_at !== null) mark(id, { seen_at: null });
      for (const kind of ["title", "state"]) if (next[kind] !== before[kind]) event(id, kind, { from: before[kind], to: next[kind] });
      if (said) event(id, "now", { to: next.now_text ?? "", ...(run_ ? { run: run_ } : {}) });
      return ask(id);
    },
    /** When the ask was last opened or opened again. */
    openedAt: (id) => get(ASK_SQL.reopened, id)?.at ?? 0,
    decisions: (messageId) => all(ASK_SQL.decided, messageId).map((r) => r.how),
    decide(messageId, askId, session, how) {
      if (askId) run(ASK_SQL.undoNone, messageId);
      const added = run(ASK_SQL.decide, messageId, askId, session, how, now()).changes === 1;
      // The user wrote about an existing line: what it said it waited for or needed may no longer hold.
      const line = added && askId && how !== "opened" ? survivor(askId) : null;
      if (line) {
        run(ASK_SQL.clearFacts, line.id);
        resetPicks(line.id);
      }
    },
    link: (kind, ref) => get(ASK_SQL.link, kind, ref) ?? null,
    /** The first write wins; a row that holds no ask takes one later (a repair, or an ask saved after it). */
    putLink({ kind, ref, askId, fromSession, how, wanted = null, nowText = null, at }) {
      run(ASK_SQL.putLink, kind, ref, askId, fromSession, how, wanted, nowText, at);
    },
    unfilled: (fromSession) => all(ASK_SQL.unfilled, fromSession),
    fill: (kind, ref, askId, how) => run(ASK_SQL.fill, askId, how, kind, ref),
    linksOfAsk: (askId) => all(ASK_SQL.linksOfAsk, askId),
    recentCards: () => all(ASK_SQL.recentCards),
    /** The project of a tracker item, or null when it has none or isn't there. */
    itemProject: (itemId) => get(ASK_SQL.itemProject, itemId)?.project_slug ?? null,
    /** The project a task ran in, or null when the box has no row for it. */
    runProject: (jobId) => get(ASK_SQL.runProject, jobId)?.project_slug ?? null,
    /** The tasks of a project that left this commit, or worked on this branch. */
    runsOfCommit: (sha, project) => all(ASK_SQL.runsOfCommit, sha, project).map((r) => r.job_id),
    runsOfBranch: (project, branch) => all(ASK_SQL.runsOfBranch, project, branch).map((r) => r.job_id),
    /** The tasks on a tracker item. */
    runsOfItem: (itemId) => all(ASK_SQL.runsOfItem, itemId).map((r) => r.job_id),
    /** What says which work a task was: its item, branch, commit and session. Null when the box has no row for it. */
    runWork: (jobId) => get(ASK_SQL.runWork, jobId) ?? null,
    saved,
    save: (key, hash, value) => run(ASK_SQL.save, key, hash, JSON.stringify(value)),
  };
}
