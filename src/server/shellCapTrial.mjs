// The shell-output cap trial's assignment (token savings 6, docs/superpowers/specs/2026-12-16-token-savings-wave1.md).
//
// A background job is in the trial's "on" arm (a result over 20,000 characters is capped as it arrives: the manta plugin's
// docs/opencode-plugins-v2/manta/lib/shellCap.ts) or its "off" arm, decided ONCE from the job's own session id: the SHA-256 of
// the id, first byte even = "on", odd = "off". Same id, same arm, on any box and in any run, so the two groups are a fixed half
// each and nothing about the work (its model, its size, its project) picks the group.
//
// The arm is written on the job's record (`shellCap`) and on its child session's metadata (`manta.shellCap`, which the plugin
// reads), so the 7-day report can split cost per job, calls per job and shell carry by arm (scripts/audit/tokens/runtime-report.mjs).
// A session with no stamp (a chat, an inline subagent, a job started before this shipped) is not in the trial and is never capped.
// Ending the trial = make `shellCapArmOf` return "off" (or delete the stamp and the plugin hook); the decision rule is AC6.4 of the spec.

import { createHash } from "node:crypto";

export const SHELL_CAP_TRIAL = "shell-cap-2026-12";

/** "on" for an even first byte of the id's SHA-256, "off" for an odd one. Deterministic. */
export function shellCapArmOf(sessionId) {
  const first = createHash("sha256").update(String(sessionId)).digest()[0];
  return first % 2 === 0 ? "on" : "off";
}

/**
 * The stamp a new job record gets: its arm and its TASK key (the id of the task's first round; a report counts a task once, however many
 * sessions it ran: resumes, subagents, follow-up rounds). A tracked follow-up round is a new launch with a new session id, but it belongs to
 * its task's first round: `from` ({ arm, task } of the round it continues; `arm` absent = that task is not in the trial) decides instead.
 */
export function shellCapStampOf({ from, childSessionId, jobId }) {
  if (from && typeof from === "object") return from.arm === "on" || from.arm === "off" ? { shellCap: from.arm, shellCapTask: from.task ?? jobId } : {};
  return { shellCap: shellCapArmOf(childSessionId), shellCapTask: jobId };
}

/** What a job's child session carries in `metadata.manta` (the plugin reads `shellCap`; the report reads the rest): the arm, the task, this round, the tracker item. */
export function shellCapMetadataOf(job) {
  if (!job?.shellCap) return {};
  return {
    shellCap: job.shellCap,
    ...(job.shellCapTask ? { shellCapTask: job.shellCapTask } : {}),
    shellCapRound: job.id,
    ...(typeof job.tracker?.itemId === "string" ? { shellCapItem: job.tracker.itemId } : {}),
  };
}
