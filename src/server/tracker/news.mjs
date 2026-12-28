// News for a project's chat (spec docs/superpowers/specs/2026-12-26-notify-by-judgment.md §3.4): what no chat hears on its own (a tracker
// hold, a question or a file of work no chat started, a task's refused `notify`) is one durable `tracker_note` of kind `news`. The chat gets it
// free with its next reply (`takeNotes`); if it doesn't within 5 minutes, one post wakes it. With no chat open, the box sends a question itself.
//
// Limits per project: news with no question shares the tracker's one post an hour (`lastPostAt`, kind `news` of `tracker_lead_post`); news holding
// a question may post every 15 minutes (kind `news-question`), whatever the tracker posted, and counts towards the hour.
import { createHash } from "node:crypto";
import { LIMIT_POST_EVERY_MS } from "./limits.mjs";

export const NEWS_WAIT_MS = 5 * 60_000;
export const QUESTION_POST_EVERY_MS = 15 * 60_000;
export const NEWS_HEAD = "From the box, not the user. No notification was sent for these:";
export const NEWS_TAIL = "Decide whether the user should be notified now. If not, end your turn without a reply.";
/** The same news handed over with a reply the chat is writing anyway: there is a reply to carry on with. */
export const NEWS_TAIL_WITH_REPLY = "Decide whether the user should be notified now, then carry on with your reply.";

/** What a newly recorded artifact is as news, or null: only one made for the person and not already seen (a file an agent made for its own use never counts). */
export function artifactNewsOf({ row, forUser, seen }) {
  return forUser && !seen ? { id: row.id, project: row.project, title: row.title } : null;
}

const oneLine = (s, max = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const hashOf = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);
export const newsLine = ({ text, card }) => `- ${text}${card ? ` (card "${card}")` : ""}`;

/**
 * @param {object} deps
 *   handle: the request store's `{ get, all, run, tx }`; lastPostAt(project): the tracker's hourly stamp (news posts included);
 *   hasChat(project) → is a chat Manta leads open; post({ project, messageId, text }) → `postToManta` without `createChat`;
 *   openCards() → the Needs-you entries open now; loadJobs() → the task records; isArtifactReady(id); wasNotified(card);
 *   boxSend({ entry }) / boxSendMessage({ message, title, urgent, sessionId, project }) → `{unreached?}`: no chat can judge, the box sends. A question
 *   stays news until its push went out (the sender then calls `withdraw`); boxRelease(card): a chat judges it, the box no longer holds it
 */
export function createNews({ handle, lastPostAt, hasChat, post, openCards, loadJobs, isArtifactReady = () => true, wasNotified = () => false, boxSend, boxSendMessage, boxRelease = () => {}, now = Date.now, warn = console.warn }) {
  const { get, all, run } = handle;

  const jobOf = async ({ jobId = null, sessionId = null }) => ((await loadJobs()) ?? []).find((j) => (jobId && j.id === jobId) || (sessionId && j.childSessionID === sessionId)) ?? null;
  /** The task that made something nobody's chat hears of (its result is posted to none), else null. A subagent's session is its task's. */
  async function unheardJob(producer) {
    const job = await jobOf(producer);
    return job?.deliverResult === false ? job : null;
  }

  function add(project, key, text, data) {
    run("INSERT OR IGNORE INTO tracker_note(project_slug,key,kind,text,data,at) VALUES (?,?,'news',?,?,?)", project ?? "", `news:${key}`, oneLine(text), JSON.stringify(data), now());
  }
  // (told, so no reply or post takes it, and marked so that `restore` can bring it back)
  const drop = (card) => run("UPDATE tracker_note SET told_at=?, data=json_set(data,'$.dropped',1) WHERE kind='news' AND told_at IS NULL AND json_extract(data,'$.card')=?", now(), card);
  const tell = (row) => run("UPDATE tracker_note SET told_at=? WHERE project_slug=? AND key=? AND told_at IS NULL", now(), row.project_slug, row.key);

  async function send(row) {
    let out;
    try {
      out = await post({ project: row.project_slug, messageId: row.message_id, text: row.text });
    } catch (e) {
      if (e?.status !== 409) { warn(`[news] couldn't tell the chat of ${row.project_slug} (tried again at the next pass): ${e?.message ?? e}`); return; }
      out = { ok: true }; // already admitted under this id
    }
    if (out?.ok) { run("UPDATE tracker_lead_post SET sent_at=? WHERE message_id=?", now(), row.message_id); return; }
    // the chat closed meanwhile: the news waits again, and the next pass treats the project as one with no chat
    handle.tx(() => {
      run("UPDATE tracker_note SET told_at=NULL WHERE project_slug=? AND kind='news' AND json_extract(data,'$.post')=?", row.project_slug, row.message_id);
      run("DELETE FROM tracker_lead_post WHERE message_id=?", row.message_id);
    });
  }

  /** The news still worth telling: a question still open (and not already notified), a file still unopened. The rest is marked told. */
  async function live(rows) {
    const open = rows.some((r) => r.data.card) ? new Map((await openCards()).map((e) => [e.id, e])) : new Map();
    return rows.filter((r) => {
      const { card, artifactId } = r.data;
      // a message is news by itself: its card only rides along
      const gone = r.data.send ? false : card ? !open.has(card) || wasNotified(card) : artifactId ? !isArtifactReady(artifactId) : false;
      // a card that looks answered is only set aside: a read that missed a source looks the same
      if (gone) card ? drop(card) : tell(r);
      else if (card) r.entry = open.get(card) ?? null;
      return !gone;
    });
  }

  async function passProject(project, rows) {
    const t = now();
    const news = await live(rows);
    if (!news.length) return;
    if (!project || !(await hasChat(project))) {
      for (const r of news) {
        if (r.data.send) {
          if (!(await boxSendMessage({ ...r.data.send, project: project || null }))?.unreached) tell(r);
        } else if (r.entry) await boxSend({ entry: r.entry }); // (stays news until the push went out: a held or failed one is handed over again)
        else tell(r); // (a file just stays in Ready)
      }
      return;
    }
    for (const r of news) if (r.data.card && !r.data.send) boxRelease(r.data.card);
    const due = news.filter((r) => t - r.at >= NEWS_WAIT_MS);
    if (!due.length) return;
    const question = due.some((r) => r.data.card);
    if (question) {
      const last = Number(get("SELECT MAX(at) AS at FROM tracker_lead_post WHERE project_slug=? AND kind='news-question'", project)?.at ?? 0);
      if (t - last < QUESTION_POST_EVERY_MS) return;
    } else if (t - lastPostAt(project) < LIMIT_POST_EVERY_MS) return;
    const messageId = `msg_${hashOf(`news|${project}|${news.map((r) => r.key).sort().join("|")}|${t}`)}`;
    const text = [NEWS_HEAD, ...news.map((r) => newsLine({ text: r.text, card: r.data.card })), NEWS_TAIL].join("\n");
    // the post is written down with the news marked in it, in one step, BEFORE it is sent: a restart sends the same message, never a second one
    const taken = handle.tx(() => {
      const still = news.filter((r) => get("SELECT 1 AS x FROM tracker_note WHERE project_slug=? AND key=? AND told_at IS NULL", r.project_slug, r.key));
      if (still.length !== news.length) return false; // a reply picked some up meanwhile: the next pass sees what is left
      for (const r of news) run("UPDATE tracker_note SET told_at=?, data=json_set(data,'$.post',?) WHERE project_slug=? AND key=?", t, messageId, r.project_slug, r.key);
      run("INSERT INTO tracker_lead_post(message_id,project_slug,kind,item_id,text,at) VALUES (?,?,?,NULL,?,?)", messageId, project, question ? "news-question" : "news", text, t);
      return true;
    });
    if (taken) await send({ message_id: messageId, project_slug: project, text });
  }

  let running = null;
  async function runPass() {
    for (const row of all("SELECT message_id, project_slug, text FROM tracker_lead_post WHERE kind IN ('news','news-question') AND sent_at IS NULL ORDER BY at, rowid")) await send(row);
    const byProject = new Map();
    for (const r of all("SELECT project_slug, key, text, data, at FROM tracker_note WHERE kind='news' AND told_at IS NULL ORDER BY at, rowid")) {
      byProject.set(r.project_slug, [...(byProject.get(r.project_slug) ?? []), { ...r, data: JSON.parse(r.data) }]);
    }
    for (const [project, rows] of byProject) {
      try { await passProject(project, rows); } catch (e) { warn(`[news] the news of ${project || "no project"} failed (tried again at the next pass): ${e?.message ?? e}`); }
    }
  }

  return {
    /**
     * A Needs-you entry that is new. It is news only when no chat hears it: a tracker or recovery hold (`entry.box`), or one asked by work that
     * posts its result to no chat. A chat's own, or one of a task whose result comes back to a chat, is that chat's already.
     */
    async needsEntry(entry) {
      let job = null;
      if (!entry.box && entry.jobId) {
        job = await jobOf({ jobId: entry.jobId });
        // a routine run's question too: its chat only hears how the run ended. (A run that ended blocked reaches it as the findings card.)
        if (!(job?.deliverResult === false || (job?.routine && entry.id.startsWith("question:")))) return false;
      } else if (!entry.box) return false;
      add(entry.project ?? job?.project?.slug ?? null, entry.id, entry.text, { card: entry.id });
      return true;
    },
    /** A routine run given up as failed, under "When there's news": the project's chat judges it. `send` is what the box sends when none is open. */
    failedRun({ project, runId, text, send: message }) {
      add(project, `routine:${runId}`, text, { send: message });
    },
    /** A file or page made for the user (`artifactNewsOf`), by `producer`: news when no chat hears of it. */
    async artifactMade(producer, { project, id, title }) {
      if (!(await unheardJob(producer))) return false;
      add(project, `artifact:${id}`, `Ready for the user: ${oneLine(title, 200)}`, { artifactId: id });
      return true;
    },
    /** A task's `notify`, which it can't send itself. The same message from the same session is one item. */
    refused({ project, sessionId, message, title, urgent, card }) {
      const said = [title, message].filter(Boolean).join(": ");
      add(project, `notify:${sessionId}:${hashOf(said)}`, `A task asked to notify the user${urgent ? " (marked urgent)" : ""}: ${said}`, { card: card ?? undefined, send: { message, title, urgent: !!urgent, sessionId } });
    },
    /** The user was notified of the card: it is told, for good. */
    withdraw(card) { run("UPDATE tracker_note SET told_at=? WHERE kind='news' AND told_at IS NULL AND json_extract(data,'$.card')=?", now(), card); },
    /** The card is no longer open (answered, dismissed, settled): its news waits for nobody, unless the same card is open again. */
    drop,
    /** The cards open now: news set aside for one of them waits again, unless the user was notified of it. */
    restore(cards) {
      const open = new Set(cards);
      for (const r of all("SELECT project_slug, key, data FROM tracker_note WHERE kind='news' AND json_extract(data,'$.dropped')=1")) {
        const { card } = JSON.parse(r.data);
        if (open.has(card) && !wasNotified(card)) run("UPDATE tracker_note SET told_at=NULL, data=json_remove(data,'$.dropped') WHERE project_slug=? AND key=?", r.project_slug, r.key);
      }
    },
    /** One pass (each minute, and after news that may have to go at once). One at a time. */
    pass() {
      running ??= runPass().finally(() => { running = null; });
      return running;
    },
  };
}
