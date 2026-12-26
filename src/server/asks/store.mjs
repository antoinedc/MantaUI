// The ask record's reads and writes (spec 2026-12-26-asks §2.1). The four tables live in the request store's file
// (requests/store.mjs creates them); `handle` is its `trackerHandle()`. Repeated calls and replies are kept in `request_mutation`, the
// store's existing table for that. Every statement starts from an index (asksPlans in asks.test.mjs).
import { randomBytes } from "node:crypto";

export const ASK_SQL = Object.freeze({
  get: "SELECT * FROM ask WHERE id=?",
  open: "SELECT * FROM ask WHERE project_slug=? AND state='open' ORDER BY updated_at DESC LIMIT ?",
  ended: "SELECT * FROM ask WHERE project_slug=? AND state IN ('done','dropped') AND updated_at>=?",
  insert: "INSERT INTO ask(id,project_slug,title,state,now_text,now_at,home_session,created_at,updated_at) VALUES (?,?,?,'open',?,?,?,?,?)",
  update: "UPDATE ask SET title=?,state=?,now_text=?,now_at=?,result=?,link=?,reason=?,updated_at=?,ended_at=? WHERE id=?",
  event: "INSERT INTO ask_event(ask_id,kind,data,at) VALUES (?,?,?,?)",
  decided: "SELECT how FROM ask_message WHERE message_id=?",
  decide: "INSERT OR IGNORE INTO ask_message(message_id,ask_id,session_id,how,at) VALUES (?,?,?,?,?)",
  undoNone: "DELETE FROM ask_message WHERE message_id=? AND ask_id='' AND how='none'",
  link: "SELECT * FROM ask_link WHERE kind=? AND ref=?",
  putLink: "INSERT INTO ask_link(kind,ref,ask_id,from_session,how,wanted,now_text,at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(kind,ref) DO UPDATE SET ask_id=excluded.ask_id,how=excluded.how WHERE ask_link.ask_id=''",
  unfilled: "SELECT * FROM ask_link WHERE from_session=? AND ask_id=''",
  fill: "UPDATE ask_link SET ask_id=?,how=? WHERE kind=? AND ref=? AND ask_id=''",
  linksOfAsk: "SELECT * FROM ask_link WHERE ask_id=?",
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
  return {
    tx: (fn) => handle.tx(fn),
    ask,
    openAsks: (project, max) => all(ASK_SQL.open, project, max),
    endedAsks: (project, since) => all(ASK_SQL.ended, project, since).sort((a, b) => b.updated_at - a.updated_at),
    create({ project, title, nowText = null, session }) {
      const id = `ask_${randomBytes(6).toString("hex")}`;
      const at = now();
      run(ASK_SQL.insert, id, project, title, nowText, nowText ? at : null, session, at, at);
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
      run(ASK_SQL.update, next.title, next.state, next.now_text, next.now_at, next.result, next.link, next.reason, at, next.ended_at, id);
      for (const kind of ["title", "state"]) if (next[kind] !== before[kind]) event(id, kind, { from: before[kind], to: next[kind] });
      if (said) event(id, "now", { to: next.now_text ?? "", ...(run_ ? { run: run_ } : {}) });
      return ask(id);
    },
    decisions: (messageId) => all(ASK_SQL.decided, messageId).map((r) => r.how),
    decide(messageId, askId, session, how) {
      if (askId) run(ASK_SQL.undoNone, messageId);
      run(ASK_SQL.decide, messageId, askId, session, how, now());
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
    saved,
    save: (key, hash, value) => run(ASK_SQL.save, key, hash, JSON.stringify(value)),
  };
}
