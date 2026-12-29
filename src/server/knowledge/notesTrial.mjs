// notesTrial.mjs — the shared-knowledge test (spec docs/superpowers/specs/2026-12-28-shared-knowledge-share-sandboxes-test.md,
// step 3): for a fixed time half of the pieces of work run without reference notes, search and read.
//
// The test is on only while `~/.manta/knowledge/notes-trial.json` (written by scripts/knowledge-trial.mjs, never by the server) says so.
// Table `notes_trial` (state.mjs): one row per task round, written before the round's session exists. Every function here swallows its own
// errors: any failure means notes as usual, and a launch is never refused or failed by this module.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { statePath } from "../../shared/paths.mjs";

export const MAX_TRIAL_MS = 31 * 24 * 3600 * 1000;
export const WITHHELD_MESSAGE = "Shared knowledge isn't available for this task. Carry on without it.";
export const trialFile = () => statePath("knowledge", "notes-trial.json");

/** "notes" for an even first byte of SHA-256(test id + unit id), "none" for an odd one. */
export const armOf = (trialId, unit) => (createHash("sha256").update(`${trialId}${unit}`).digest()[0] % 2 === 0 ? "notes" : "none");

/** The test that is on at `now`, or null: no file, an invalid one, longer than 31 days, or outside its dates. */
export function activeTrial(now = Date.now(), file = trialFile()) {
  try {
    const t = JSON.parse(readFileSync(file, "utf8"));
    const valid = typeof t?.id === "string" && t.id !== "" && Number.isFinite(t.startsAt) && Number.isFinite(t.endsAt) && t.endsAt - t.startsAt <= MAX_TRIAL_MS;
    return valid && now >= t.startsAt && now < t.endsAt ? t : null;
  } catch (e) {
    if (e?.code !== "ENOENT") console.warn("[knowledge] the notes test's file can't be read; everyone gets notes:", e?.message ?? e);
    return null;
  }
}

/**
 * deps: db() → the state database or null (waits for it to open), getSession(id), slugOf(sessionId), now, file.
 */
export function createNotesTrial({ db, getSession, slugOf = () => null, now = Date.now, file } = {}) {
  const quietly = async (what, fallback, fn) => {
    try {
      return await fn();
    } catch (e) {
      console.warn(`[knowledge] notes test: ${what} failed:`, e?.message ?? e);
      return fallback;
    }
  };

  /**
   * A round is about to get its session. `startedBefore(unit, at)`: did this piece of work have a round before `at`?
   * Routines are never assigned. A follow-up inherits its earlier round's unit and group; one without a row began outside the test.
   */
  const roundStarted = (job, { startedBefore } = {}) =>
    quietly("recording a round", undefined, async () => {
      const trial = activeTrial(now(), file);
      if (!trial || !job?.id || !job.childSessionID || job.routine) return;
      const store = await db();
      if (!store) return;
      const earlier = job.continues ?? job.askRef?.continues;
      const rowOf = (jobId) => store.prepare("SELECT unit, arm FROM notes_trial WHERE job_id = ? AND trial = ?").get(jobId, trial.id);
      let found = rowOf(job.id) ?? (earlier ? rowOf(earlier) : undefined);
      if (!found) {
        if (earlier || job.createdAt < trial.startsAt) return; // (a paused task from before the test, resumed in it)
        const unit = job.item?.id ?? job.tracker?.itemId ?? job.rootJobId ?? job.id;
        found = store.prepare("SELECT unit, arm FROM notes_trial WHERE unit = ? AND trial = ? LIMIT 1").get(unit, trial.id);
        if (!found) {
          if (await startedBefore?.(unit, trial.startsAt)) return;
          found = { unit, arm: armOf(trial.id, unit) };
        }
      }
      store
        .prepare(
          `INSERT INTO notes_trial (job_id, trial, unit, arm, session_id, parent_session_id, slug, agent, place, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(job_id) DO UPDATE SET session_id = excluded.session_id, place = excluded.place`,
        )
        .run(job.id, trial.id, found.unit, found.arm, job.childSessionID, job.parentSessionID ?? null, job.item?.project ?? job.tracker?.project ?? null, job.agent ?? null, placeOf(job), job.startedAt ?? now());
    });

  const placeOf = (job) => (job.place?.on === "machine" ? "sandbox" : "box");

  const usageOf = (job) => [job.jobProgress?.usage?.costUsd ?? null, job.jobProgress?.usage?.tokens ?? null];

  /** The round ended (or usage of an ended round arrived late). */
  const roundEnded = (job) =>
    quietly("recording the end of a round", undefined, async () => {
      if (!job?.id || !job.finishedAt) return;
      const store = await db();
      store
        ?.prepare("UPDATE notes_trial SET ended_at = ?, status = ?, usd = ?, tokens = ?, place = ?, slug = COALESCE(slug, ?) WHERE job_id = ?")
        .run(job.finishedAt, job.status, ...usageOf(job), placeOf(job), slugOf(job.childSessionID), job.id);
    });

  /** A launch that was undone before anything ran: it is no round. */
  const roundDropped = (jobId) =>
    quietly("dropping an undone round", undefined, async () => {
      (await db())?.prepare("DELETE FROM notes_trial WHERE job_id = ? AND ended_at IS NULL").run(jobId);
    });

  /** Is this session (or the task it is a subagent of) in the group without notes, while the test is on? */
  const withheld = (sessionID) =>
    quietly("looking up a session's group", false, async () => {
      const trial = activeTrial(now(), file);
      if (!trial || typeof sessionID !== "string") return false;
      const store = await db();
      if (!store) return false;
      const byId = store.prepare("SELECT arm FROM notes_trial WHERE session_id = ? AND trial = ? ORDER BY rowid DESC LIMIT 1");
      let sid = sessionID;
      for (let depth = 0; sid && depth < 4; depth++) {
        const row = byId.get(sid, trial.id);
        if (row) return row.arm === "none";
        sid = (await getSession?.(sid))?.parentID ?? null;
      }
      return false;
    });

  return { roundStarted, roundEnded, roundDropped, withheld };
}
