// The tracker's side of a plan limit (spec docs/superpowers/specs/2026-12-17-unattended-work-reliability.md §4.B).
//
// A queued task whose handler's plan is at its limit is not launched: its row waits until the reset time the limit names (plus a spread of up to 10
// minutes, so a whole box doesn't restart in one second), makes no session and holds nothing. The project's lead chat is told ONCE per limit episode
// (provider × reset time) with the items that wait, so it can relaunch any of them on another agent or model as it does today; items that join the
// episode later go into the next post (at most one an hour per project), and one short post says when the limit has reset. Nothing here picks or
// swaps a model, and nothing is a hold for the user.
//
// The book is rows in the request store: `tracker_limit` (one per waiting row, with the episode it belongs to and whether the lead was told) and
// `tracker_limit_post` (one per episode: when it was last posted, the items it named, whether the reset was posted). Factory over the engine's own
// store handle; all I/O (the post, the clock, the log) is injected.
import { createHash } from "node:crypto";

export const LIMIT_JITTER_MAX_MS = 10 * 60_000;
/** At most one limit post per project in this time. */
export const LIMIT_POST_EVERY_MS = 3_600_000;
/** A task of one label round isn't launched again within this long of its last launch, and at most `LAUNCHES_PER_ROUND` times in all. */
export const LAUNCH_SPACING_MS = 3_600_000;
export const LAUNCHES_PER_ROUND = 4;
const EPISODE_BUCKET_MS = 10 * 60_000; // two readings of one reset time that differ by seconds are one episode
const LISTED_MAX = 15;

const episodeOf = (resetsAt) => Math.round(resetsAt / EPISODE_BUCKET_MS) * EPISODE_BUCKET_MS;

/** A row's spread after the reset time: stable per row (so a pass that parks it again changes nothing), 0 up to `LIMIT_JITTER_MAX_MS`. */
export function jitterOf(id) {
  return createHash("sha256").update(String(id)).digest().readUInt32BE(0) % LIMIT_JITTER_MAX_MS;
}

/** The wait's reason: what Fleet and the logs say. */
export const limitReason = (limit, formatTime) => `the ${limit.label} plan is at its limit until ${formatTime(limit.resetsAt)}`;

/** "#176, #177 (needs build, @dev); #5 (needs sign-off, @other)": the items grouped by what they wait for and who handles it. */
function itemsText(items) {
  const groups = new Map();
  for (const it of items.slice(0, LISTED_MAX)) {
    const key = `${it.label}\u0000${it.handler}`;
    if (!groups.has(key)) groups.set(key, { label: it.label, handler: it.handler, numbers: [] });
    groups.get(key).numbers.push(it.number);
  }
  const text = [...groups.values()].map((g) => `${g.numbers.map((n) => `#${n}`).join(", ")} (${g.label}, @${g.handler})`).join("; ");
  return items.length > LISTED_MAX ? `${text}; and ${items.length - LISTED_MAX} more` : text;
}

/** "#5, #7": the numbers of the items the user is being asked about (spec 2026-12-18-pinned-go-model-at-limit-ask FR-009). */
const numbersText = (items) => items.map((it) => `#${it.number}`).join(", ");

export const limitPostText = ({ label, resetsAt, items }, formatTime) => {
  const head = `The ${label} plan is at its limit until ${formatTime(resetsAt)}. These items wait for it: ${itemsText(items)}.`;
  const asked = items.filter((it) => it.asked);
  // an item whose model the user picked by hand and who is being asked is not the lead's to move to another model
  if (asked.length === 0) return `${head} Relaunch any of them on another agent or model if they shouldn't wait.`;
  const rest = items.filter((it) => !it.asked);
  return `${head} The user is asked whether to run ${numbersText(asked)} on another model; don't relaunch ${asked.length === 1 ? "it" : "them"} on another model yourself.${rest.length ? ` Relaunch any of the others on another agent or model if they shouldn't wait.` : ""}`;
};
export const resetPostText = ({ label, items }) =>
  `The ${label} plan limit has reset. These items no longer wait for it and start again: ${itemsText(items)}.`;

/**
 * @param {object} deps
 * @param {{ get: Function, all: Function, run: Function, tx: Function }} deps.h  the request store's tracker handle
 * @param {() => number} deps.now
 * @param {(ms: number) => string} deps.formatTime
 * @param {{ warn?: Function }} [deps.log]
 */
export function createLimitBook({ h, now, formatTime, log = {} }) {
  const { get, all, run } = h;
  const said = new Set(); // `${dispatchId}:${resetsAt}` already logged as a breaker line

  /**
   * Makes a waiting row wait for a limit (inside a transaction the caller owns): its start time is the reset time plus the row's spread, it keeps
   * its place and its attempts, and it is on the book. Idempotent: parking an already parked row for the same limit changes nothing.
   */
  function park(d, limit, { project, number } = {}) {
    const nextAt = limit.resetsAt + jitterOf(d.id);
    run("UPDATE dispatch SET next_at=? WHERE id=? AND state='waiting'", nextAt, d.id);
    run("INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) VALUES (?,?,?,?,?) ON CONFLICT(dispatch_id) DO UPDATE SET kind=excluded.kind, reason=excluded.reason, last_at=excluded.last_at", d.id, "limit", limitReason(limit, formatTime), now(), now());
    const before = get("SELECT resets_at FROM tracker_limit WHERE dispatch_id=?", d.id);
    const project_slug = project ?? get("SELECT i.project_slug AS p FROM item i WHERE i.id=?", d.item_id)?.p;
    run("INSERT INTO tracker_limit(dispatch_id,project_slug,provider,provider_label,resets_at,told_at,parked_at) VALUES (?,?,?,?,?,NULL,?) ON CONFLICT(dispatch_id) DO UPDATE SET provider=excluded.provider, provider_label=excluded.provider_label, parked_at=CASE WHEN tracker_limit.resets_at=excluded.resets_at THEN COALESCE(tracker_limit.parked_at, excluded.parked_at) ELSE excluded.parked_at END, told_at=CASE WHEN tracker_limit.resets_at=excluded.resets_at THEN tracker_limit.told_at ELSE NULL END, resets_at=excluded.resets_at", d.id, project_slug, limit.provider, limit.label, limit.resetsAt, now());
    // work parked again for an episode whose reset was already told: that reset was not the real one, so the real one is told when it comes
    run("UPDATE tracker_limit_post SET reset_posted_at=NULL WHERE project_slug=? AND provider=? AND resets_at=? AND reset_posted_at IS NOT NULL", project_slug, limit.provider, episodeOf(limit.resetsAt));
    const key = `${d.id}:${limit.resetsAt}`;
    if (!said.has(key) && before?.resets_at !== limit.resetsAt) {
      said.add(key);
      log.info?.(`[supervise] breaker item=${project_slug}#${number ?? get("SELECT number FROM item WHERE id=?", d.item_id)?.number} provider=${limit.provider} wait-until=${new Date(nextAt).toISOString()}`);
    }
    return nextAt;
  }

  /**
   * Is a parked row let go? Only on evidence the wall is down: its stored reset time has passed, or a poller reading TAKEN AFTER it was parked says
   * the plan has room. No reading, an unreadable one or a limit fact lost at a restart is never room. `room`: what `limitForHandler` answered now.
   */
  function releasable(row, room) {
    if (row.resetsAt <= now()) return true;
    return !!room && room.limited === false && Number.isFinite(room.roomAt) && room.roomAt > (row.parkedAt ?? 0);
  }

  /** A row no longer waits for a limit (it starts, ended, or the limit is gone): off the book. */
  function forget(dispatchId) {
    run("DELETE FROM tracker_limit WHERE dispatch_id=?", dispatchId);
    run("DELETE FROM tracker_wait WHERE dispatch_id=? AND kind='limit'", dispatchId);
    run("DELETE FROM tracker_pin_ask WHERE dispatch_id=? AND model IS NULL", dispatchId); // (the user is no longer being asked; a model they chose stays until the launch uses it)
  }

  /** Rows on the book whose launch row is no longer waiting have nothing left to wait for. */
  function sweepGone() {
    run("DELETE FROM tracker_limit WHERE dispatch_id NOT IN (SELECT id FROM dispatch WHERE state='waiting')");
  }

  /** Every row on the book that a post may name. */
  function parked() {
    return all(`SELECT tl.dispatch_id AS dispatchId, tl.parked_at AS parkedAt, tl.project_slug AS project, tl.provider AS provider, tl.provider_label AS label, tl.resets_at AS resetsAt, tl.told_at AS toldAt,
        i.number AS number, l.name AS labelName, d.handler AS handler, (pa.asked_at IS NOT NULL) AS asked
      FROM tracker_limit tl JOIN dispatch d ON d.id=tl.dispatch_id JOIN item i ON i.id=d.item_id JOIN label l ON l.id=d.label_id LEFT JOIN tracker_pin_ask pa ON pa.dispatch_id=tl.dispatch_id
      WHERE d.state='waiting' AND i.state_category IN ('open','active') AND i.held IS NULL ORDER BY tl.project_slug, i.number`); // (an item held for the user is not waiting for the plan)
  }

  const messageId = (project, provider, episode, kind, seq) => `msg_${createHash("sha256").update(`limit-post|${project}|${provider}|${episode}|${kind}|${seq}`).digest("hex").slice(0, 32)}`;
  const itemOf = (r) => ({ number: r.number, label: r.labelName, handler: r.handler, dispatchId: r.dispatchId, ...(r.asked ? { asked: true } : {}) });

  /**
   * The posts due now, through `postToManta` (the lead chat's ordinary tracker post, which wakes an idle lead and queues behind a busy one):
   * a project's first post of an episode, the next one for items that joined it (at most one an hour per project), and the one short post after
   * the reset. A post that finds no chat, or fails, is tried again at the next pass (the same message id, so a retry is never a second message).
   */
  async function postDue(postToManta) {
    if (typeof postToManta !== "function") return { posted: 0 };
    const t = now();
    let posted = 0;
    const groups = new Map(); // project|provider|episode → { project, provider, label, resetsAt, rows }
    for (const r of parked()) {
      const key = `${r.project}|${r.provider}|${episodeOf(r.resetsAt)}`;
      if (!groups.has(key)) groups.set(key, { project: r.project, provider: r.provider, label: r.label, resetsAt: r.resetsAt, episode: episodeOf(r.resetsAt), rows: [] });
      groups.get(key).rows.push(r);
    }
    const lastPostOf = lastPostAt;
    const told = new Set();
    for (const g of groups.values()) {
      if (!g.rows.some((r) => r.toldAt == null)) continue;
      if (told.has(g.project) || t - lastPostOf(g.project) < LIMIT_POST_EVERY_MS) continue; // one post an hour per project; the rest goes in the next
      const ep = get("SELECT * FROM tracker_limit_post WHERE project_slug=? AND provider=? AND resets_at=?", g.project, g.provider, g.episode);
      const seq = Number(ep?.posts ?? 0);
      const items = g.rows.map(itemOf);
      let out;
      try { out = await postToManta({ project: g.project, messageId: messageId(g.project, g.provider, g.episode, "limit", seq), text: limitPostText({ label: g.label, resetsAt: g.resetsAt, items }, formatTime) }); } catch (e) {
        log.warn?.(`[tracker] couldn't tell the lead chat of ${g.project} about the ${g.label} limit: ${e?.message ?? e}`);
        continue;
      }
      if (!out?.ok) continue; // no chat of the project is open: asked again at the next pass
      h.tx(() => {
        run("INSERT INTO tracker_limit_post(project_slug,provider,resets_at,provider_label,last_post_at,posts,items,until_at,reset_posted_at) VALUES (?,?,?,?,?,1,?,?,NULL) ON CONFLICT(project_slug,provider,resets_at) DO UPDATE SET last_post_at=excluded.last_post_at, posts=tracker_limit_post.posts+1, items=excluded.items, until_at=excluded.until_at",
          g.project, g.provider, g.episode, g.label, t, JSON.stringify(items), g.resetsAt);
        for (const r of g.rows) run("UPDATE tracker_limit SET told_at=? WHERE dispatch_id=?", t, r.dispatchId);
      });
      told.add(g.project);
      posted += 1;
      log.info?.(`[supervise] tell-lead project=${g.project} provider=${g.provider} items=${items.length} resets=${new Date(g.resetsAt).toISOString()}`);
    }
    // a told episode that is over (its reset time passed, or nothing waits on it any more): one short post naming what starts again
    for (const ep of all("SELECT * FROM tracker_limit_post WHERE reset_posted_at IS NULL AND last_post_at IS NOT NULL")) {
      const stillWaiting = groups.has(`${ep.project_slug}|${ep.provider}|${ep.resets_at}`);
      if (stillWaiting && ep.until_at > t) continue;
      const items = JSON.parse(ep.items).filter((it) => {
        const row = get("SELECT d.state AS state, i.state_category AS cat, i.held AS held FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.id=?", it.dispatchId);
        return row && ["waiting", "claimed", "launched"].includes(row.state) && ["open", "active"].includes(row.cat) && !row.held;
      });
      if (items.length && t - lastPostOf(ep.project_slug) < LIMIT_POST_EVERY_MS) continue; // the hour's one post of this project is spent (a limit that flaps is not told every time); tried again later
      if (items.length) {
        let out;
        try { out = await postToManta({ project: ep.project_slug, messageId: messageId(ep.project_slug, ep.provider, ep.resets_at, "reset", ep.last_post_at), text: resetPostText({ label: ep.provider_label, items }) }); } catch (e) {
          log.warn?.(`[tracker] couldn't tell the lead chat of ${ep.project_slug} the ${ep.provider_label} limit has reset: ${e?.message ?? e}`);
          continue;
        }
        if (!out?.ok) continue;
        posted += 1;
        log.info?.(`[supervise] tell-lead project=${ep.project_slug} provider=${ep.provider} items=${items.length} reset=${new Date(ep.resets_at).toISOString()}`);
      }
      run("UPDATE tracker_limit_post SET reset_posted_at=?, last_post_at=CASE WHEN ? THEN ? ELSE last_post_at END WHERE project_slug=? AND provider=? AND resets_at=?", t, items.length ? 1 : 0, t, ep.project_slug, ep.provider, ep.resets_at);
    }
    return { posted };
  }

  /**
   * When this project's lead chat was last told anything by the tracker (0: never): a plan limit (every kind of post of the book) or the holds handed to the
   * lead (`tracker_lead_post`, kind "holds"), so both share the one hourly cap. A user's answer carried to the lead (kind "answer") is not a digest and is not counted.
   */
  function lastPostAt(project) {
    const limit = Number(get("SELECT MAX(COALESCE(last_post_at,0)) AS at FROM tracker_limit_post WHERE project_slug=?", project)?.at ?? 0);
    const holds = Number(get("SELECT MAX(COALESCE(sent_at,0)) AS at FROM tracker_lead_post WHERE project_slug=? AND kind='holds'", project)?.at ?? 0);
    return Math.max(limit, holds);
  }

  return { park, forget, releasable, sweepGone, parked, postDue, lastPostAt, postEveryMs: LIMIT_POST_EVERY_MS };
}
