// V2 twin of docs/opencode-tools/delegate.ts → delegate / delegate_list /
// delegate_send / delegate_stop. manta-server owns the background job engine
// (src/server/delegate.mjs). The "you do NOT have the result yet" return string
// is load-bearing — do not soften it.

import { call as serverCall } from "../lib/server.ts";
import { arr, input, noInput, obj, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";
import { requestArgs, requestFields, requestOptional } from "../lib/requestFields.ts";

// What a model is told when the box was full and its launch was queued instead of refused (the box starts it by itself). Also what
// `agent_handoff` and `agent_start_task` say (agents.ts imports it: this file is installed with the V1 tools, that one is V2 only).
export function queuedText(position: unknown, jobId: unknown): string {
  return (
    `Queued: all background slots are busy. It is number ${Number(position) || 1} in line and starts by itself when a slot frees; ` +
    "its result comes back to this chat like any task. Do not schedule a retry and do not hand it off again. " +
    `To cancel it, stop it like a running task. (job ${jobId})`
  );
}

// The `onBox` argument of `delegate` and `delegate_send` (the V1 twin imports it too), as `agent_handoff` words it.
export const ON_BOX_DESCRIPTION =
  "Optional: true keeps this task on the box, for work that needs Docker or a private network, to open a pull request with no `git_publish` tool, " +
  "or when the user says so. Otherwise a suitable task may run on another server or machine. The task keeps it, follow-ups included.";

// The `base` argument of `delegate` (the V1 twin imports it, so the two never drift).
export const BASE_DESCRIPTION =
  "Optional: the branch (or commit) the job's branch starts from, only for a job that must stack on unmerged work, " +
  "e.g. another job's branch from `delegate_list`. Omit it: a job then starts from the remote's default branch, freshly " +
  "fetched, and its first message says which commit that was. A name that isn't a branch, remote branch or commit refuses the launch.";

// The `ask` and `now` arguments of a launch (spec 2026-12-26-asks §2.4; the V1 twin imports the texts). The box ignores them where no asks are recorded.
export const ASK_DESCRIPTION =
  "Optional, only when the `ask` tool is offered to you: the ask this work is for, by the ask's id, or its exact title when you open it in this same step.";
export const NOW_DESCRIPTION =
  "Optional, only when the `ask` tool is offered to you: one plain sentence on what is happening now for that ask, in the user's everyday words, at most 90 characters.";
export const askFields = () => ({ ask: str(ASK_DESCRIPTION), now: str(NOW_DESCRIPTION) });
export const askOptional = ["ask", "now"];
/** Sent exactly as written: the box compares the body with the running call. */
export const askArgs = (args: Record<string, unknown>) => Object.fromEntries(askOptional.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));

/** What the box says about the ask a launch named (`askNote` in its answer), at the end of the reply; nothing when it says nothing. */
export const askNoteText = (res: any): string => (res?.askNote ? ` ${res.askNote}` : "");

// The `effort` argument of `delegate`, `agent_handoff` and `agent_start_task`, and how their answers name it.
export const EFFORT_DESCRIPTION =
  'Optional reasoning effort level the task\'s model offers (e.g. "high"), kept by later rounds; set it only when the user asks or the work clearly needs more or less thinking.';
export function effortText(effort: unknown, note?: unknown): string {
  return (effort ? ` Effort: ${effort}.` : "") + (note ? ` ${note}` : "");
}

function humanMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

// One job as a line, plus (when the box sent a progress `view`) a status line and the last milestones.
function describeJob(j: any): string {
  // `title` is the plain-language title; `name` is only the slug that names the branch (older boxes send no title)
  const agent = j?.agentName ?? (typeof j?.agent === "string" ? j.agent.replace(/^agent[-:]/, "") : "");
  // a queued job says its place in line (`waiting`, written by the box) instead of the bare status word
  const parts = [`${j?.id ?? ""}`, `"${j?.title || j?.name || ""}"`, j?.status === "queued" && j?.waiting ? `queued (${j.waiting})` : (j?.status ?? "?")];
  if (agent) parts.push(`agent=${agent}`);
  if (j?.branch) parts.push(`branch=${j.branch}`);
  if (j?.worktree) parts.push(`worktree`);
  if (j?.effort) parts.push(`effort=${j.effort}`);
  if (Number(j?.attempt) > 1) parts.push(`round ${j.attempt}`);
  const lines = [parts.join(" ")];
  const v = j?.view;
  if (j?.machineLine) lines.push(`  ${j.machineLine}`);
  if (v && typeof v === "object") {
    const bits = [String(v.state ?? "")];
    if (v.headline) bits.push(`"${v.headline}"`);
    if (v.steps) bits.push(`steps ${v.steps.done}/${v.steps.total}`);
    if (v.startedAt != null) bits.push(`elapsed ${humanMs((v.endedAt ?? v.asOf) - v.startedAt)}`);
    if (v.lastProgressAt != null && v.asOf - v.lastProgressAt >= 3 * 60_000) bits.push(`quiet ${humanMs(v.asOf - v.lastProgressAt)}`);
    if (v.ceilingAt != null) bits.push(`time left ${humanMs(v.ceilingAt - v.asOf)}`);
    lines.push(`  ${bits.filter(Boolean).join(" · ")}`);
    const ms = Array.isArray(v.milestones) ? v.milestones.slice(0, 3) : [];
    if (ms.length > 0) lines.push(`  milestones: ${ms.map((m: any) => m.text).join(" | ")}`);
  }
  return lines.join("\n");
}

export const createTools = (call = serverCall) => ({
  delegate: {
    name: "delegate",
    description: [
      "Run a piece of work in the background — in its own session, git worktree and",
      "branch — and get its result back automatically as a later message. This is",
      "THE way to hand work to another agent on this box: the user sees every job as",
      "a row in the sidebar and can open or stop it. Use it whenever the work",
      "doesn't block what you do next and it edits files: implementing a feature or",
      "fix, a refactor, a test-suite run-and-fix, an investigation that must not",
      "touch your checkout. Split independent pieces into parallel jobs (the box limits",
      "how many run at once); each one is a full model session, so don't start jobs whose result",
      "you won't use. Prefer it over driving opencode sessions yourself (scripts",
      "calling opencode's HTTP API, wait-for-idle scripts, sleep/poll loops, tmux):",
      "that work has no managed launch (no worktree, no permission scoping) and its",
      "result is never delivered to you — Manta can only show it. For read-only",
      "research use the built-in helper (subagent) tool instead. Count on a helper's",
      "answer coming back later, as a separate message: if the call returns without",
      "it, end your turn and go on when it arrives; never guess it. The job starts",
      "with NO knowledge of this conversation:",
      "put the goal, paths, constraints and what \"done\" looks like in the prompt.",
      "A job may ask the user with the `question` tool: the question returns at once",
      "with a note, the job keeps working on what doesn't depend on it, and the",
      "user's answer arrives later as a message to the job.",
      "When a job of yours has finished and you want another round from the same",
      "worker (a fix round after review, the next milestone), use `delegate_send`",
      "with its id — it keeps the job's context, worktree and branch. This call",
      "returns IMMEDIATELY and you do NOT have the result yet — it arrives on its",
      "own; do not report or guess it before then, and do not poll. A background job",
      "cannot start background jobs of its own. A job is stopped after 4 hours of work",
      "(`maxDurationMinutes` sets another limit, 10 to 720) or after 15 minutes with no",
      "progress; give a job you started more time with `delegate_extend`. When all background slots are",
      "busy the box queues the job and starts it by itself when a slot frees: never create a retry schedule for a",
      "refused or queued handoff.",
    ].join(" "),
    input: input(
      {
        prompt: str(
          "The full task prompt for the background job. The job's session has no " +
            "knowledge of this conversation, so include everything it needs: the " +
            "goal, the relevant files/paths, constraints, and what 'done' looks like.",
        ),
        model: str(
          "Optional model id for the job's session, as free text.\u200b " +
            "Naming a model is the OFF switch for automatic routing: the job " +
            "runs on EXACTLY this model and Auto never overrides it. It must be " +
            "a model you approved (ticked) for subagents on this box — an " +
            "unapproved / unknown value fails loudly naming the closest " +
            "candidates rather than silently picking a different model. " +
            "Omit to let Auto route the subagent on its own intent. " +
            "Not validated client-side.",
        ),
        effort: str(EFFORT_DESCRIPTION),
        subagent_type: str(
          "The subagent type / role for this background job, passed to the " +
            "router as the job's intent ('general', 'explore', 'build', 'plan', " +
            "or a custom named agent). Auto applies that agent's tier floor. " +
            "Omit to default to 'general'.",
        ),
        tools: arr(
          obj(
            {
              permission: str(
                'The opencode permission category the job needs, e.g. "bash", ' +
                  '"edit" (covers write/edit/apply_patch), "read" (covers ' +
                  'read/glob/grep), "webfetch". A bash/edit/read grant with pattern ' +
                  '"**" also lets the job reach files outside its worktree.',
              ),
              pattern: str(
                'A glob pattern scoping the grant, e.g. "pytest *", "**/*.ts", ' +
                  '"/tmp/*". Matches the `patterns` field on a PermissionRequest.',
              ),
            },
            ["permission", "pattern"],
          ),
          "The access the job needs, declared up front. When trust mode is OFF, " +
            "the user sees ONE approval card before the job starts (Start / Edit " +
            "access / Not now) listing exactly what it will be allowed to do; the " +
            "job then NEVER asks again. A catch-all deny is appended automatically " +
            "so any tool you did NOT declare is refused (not prompted). Declare " +
            "the minimum set: a job lacking a tool it needs FAILS its first " +
            "command instead of hanging. Omit when the job needs no tool access.",
        ),
        maxDurationMinutes: {
          type: "integer",
          minimum: 10,
          maximum: 720,
          description:
            "Optional hard limit for the job, in minutes (an integer, 10 to 720). Default 4 hours " +
            "of work; the job is also stopped after 15 minutes with no progress. You can add " +
            "time to a running job later with `delegate_extend`.",
        },
        topic: str("Optional: the id of an existing topic of this chat (from the topic note's list) whose work this job continues. The job then joins that topic. Leave it out otherwise: topics are retired and no new one is made."),
        item: str("Optional: the tracker item (its id or #number) this job is for. Without one the box files an item from the job's title; give new work a title that names the deliverable."),
        base: str(BASE_DESCRIPTION),
        onBox: { type: "boolean", description: ON_BOX_DESCRIPTION },
        ...requestFields(),
        ...askFields(),
      },
      ["model", "effort", "subagent_type", "tools", "maxDurationMinutes", "topic", "item", "base", "onBox", ...requestOptional, ...askOptional],
    ),
    async execute(args, context) {
      const res = await call("POST", "/api/delegate", {
        prompt: args.prompt,
        model: args.model,
        subagent_type: args.subagent_type,
        ...(args.effort ? { effort: args.effort } : {}),
        tools: args.tools,
        maxDurationMinutes: args.maxDurationMinutes,
        ...(args.topic ? { topic: args.topic } : {}),
        ...(args.item ? { item: args.item } : {}),
        ...(args.base ? { base: args.base } : {}),
        onBox: args.onBox,
        sessionID: context.sessionID,
        directory: context.directory,
        messageID: context.messageID,
        callID: context.callID,
        ...requestArgs(args),
        ...askArgs(args),
      });
      const name = res?.job?.name ?? res?.name ?? "background";
      if (res?.status === "pending_binding") return `Request binding pending (operation ${res.operationId}); no job has started. Do not start another.`;
      const id = res?.job?.id ?? res?.id ?? "";
      const effort = effortText(res?.job?.effort, res?.effortNote);
      if (res?.queued === true) return queuedText(res.position, id) + effort + askNoteText(res);
      if (res && res.ok === false) {
        // The job was declined (user picked "Not now") or the approval timed out.
        // Surface the reason so the model does not retry blindly.
        return `Background job "${name}" was not started: ${res?.error ?? "declined"}.`;
      }
      return (
        `Started background job "${name}" (id ${id}). It runs in its own session and\n` +
        "worktree; the main conversation is not blocked. You do NOT have its results yet\n" +
        "— they will arrive as a separate message when it finishes. Do not report or\n" +
        "guess its findings before then." +
        effort +
        askNoteText(res)
      );
    },
  },
  delegate_list: {
    name: "delegate_list",
    description: [
      "List the background jobs belonging to THIS session (jobs it started, plus any",
      'still running). Use this to answer a user\'s "what\'s running?" / "what',
      'background jobs did I start?" question — NOT to wait for a job to finish.',
      "It lists every job this session started: with `delegate`, with `agent_handoff`",
      "(Manta's lead) or with `agent_start_task` (an agent in its own conversation).",
      "Completion arrives on its own as a separate later message, so do not call this",
      "in a poll loop. Each entry has id, title, status (queued/running/done/failed/stopped),",
      "the agent doing it, branch, worktree, and timestamps; a running job also shows its",
      "progress (state, headline, steps, milestones, time left). A job with status",
      "`running` is the one holding a background slot (`queued` is waiting for one and holds none); stop one you no longer want with",
      "`delegate_stop`; send one a message with `delegate_send`. It also lists the jobs started by an",
      "earlier part of this conversation (before a handoff or a clear). To see what a running job is",
      "actually doing, use `peers_inspect` on that session.",
    ].join(" "),
    input: noInput(),
    async execute(_args, context) {
      const res = await call(
        "GET",
        `/api/delegate?sessionID=${encodeURIComponent(context.sessionID ?? "")}`,
      );
      const jobs = (Array.isArray(res?.jobs) ? res.jobs : []).filter((j: any) => !j?.supersededBy);
      if (jobs.length === 0) return "No background jobs for this session.";
      const lines = jobs.map(describeJob);
      return `Background jobs (${jobs.length}):\n` + lines.join("\n");
    },
  },
  delegate_send: {
    name: "delegate_send",
    description: [
      "Send a message to one of YOUR background jobs — one you started with `delegate`, `agent_handoff`",
      "or `agent_start_task` (also in an earlier part of this conversation). While the job is RUNNING the",
      "message steers it: it reads it at its next step and goes on (no new round, its one result still",
      "comes back to you). Once it has FINISHED, the message starts another round of work in the same",
      "session, worktree and branch (a fix round after a review, the next milestone, a follow-up question),",
      "cheaper and better than a new job for the same work; wait until the previous result has reached you.",
      "A paused or queued job can't take a message (resume it, or wait for its slot). The result of the new",
      "round comes back to you automatically as a later message — do not poll. Returns immediately; you do",
      "NOT have the result yet.",
    ].join(" "),
    input: input({
      id: str("The id of the background job to send to, from `delegate_list`: a running one is steered, a finished one gets another round."),
      prompt: str(
        "The message. For a running job: what to change or answer, in a few plain sentences. For a finished one: what the job should do in " +
          "this round; it keeps its earlier context, but state the new task, paths and constraints explicitly.",
      ),
      onBox: { type: "boolean", description: `${ON_BOX_DESCRIPTION} Counts when the message starts another round; a running job is only steered.` },
      ...requestFields(),
      ...askFields(),
    }, ["onBox", ...requestOptional, ...askOptional]),
    async execute(args, context) {
      let res: any;
      try {
        res = await call("POST", `/api/delegate/${encodeURIComponent(args.id)}/send`, {
          prompt: args.prompt,
          onBox: args.onBox,
          sessionID: context.sessionID,
          messageID: context.messageID,
          callID: context.callID,
          ...requestArgs(args),
          ...askArgs(args),
        });
      } catch (e: any) {
        return `Could not send to background job "${args.id}": ${e?.message ?? e}.`;
      }
      const name = res?.job?.name ?? args.id;
      if (res?.status === "pending_binding") return `Request binding pending (operation ${res.operationId}); no job has started. Do not start another.`;
      if (res?.ok === false) return `Could not send to background job "${args.id}": ${res.error}.`;
      if (res?.steered === true) {
        return `Sent your message to the running job "${args.id}". It reads it at its next step and goes on; its result will still arrive as a separate message. Do not report or guess it before then.${askNoteText(res)}`;
      }
      const id = res?.job?.id ?? "";
      if (res?.queued === true) return queuedText(res.position, id) + effortText(res?.job?.effort, res?.effortNote) + askNoteText(res);
      return (
        `Sent another round to background job "${name}" (id ${id}). You do NOT have its\n` +
        "result yet — it will arrive as a separate message when this round finishes. Do\n" +
        "not report or guess it before then." +
        effortText(res?.job?.effort, res?.effortNote) +
        askNoteText(res)
      );
    },
  },
  delegate_extend: {
    name: "delegate_extend",
    description: [
      "Give one of YOUR running background jobs more time. A job is stopped when it",
      "reaches its time limit (`delegate_list` shows the time left). Use this when a",
      "job is making real progress but will not finish before then: add 15 to 480",
      "minutes with a short reason (a job can have 12 hours at most). It does nothing",
      "for a job that is stalled or finished, and you cannot extend another session's",
      "job.",
    ].join(" "),
    input: input({
      id: str("The id of the running background job to extend, from `delegate_list`."),
      minutes: {
        type: "integer",
        minimum: 15,
        maximum: 480,
        description: "How many minutes to add to the job's time limit (an integer, 15 to 480).",
      },
      reason: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        description: "Why the job needs more time, in a short sentence (1 to 200 characters).",
      },
    }),
    async execute(args, context) {
      let res: any;
      try {
        res = await call("POST", `/api/delegate/${encodeURIComponent(args.id)}/extend`, {
          minutes: args.minutes,
          reason: args.reason,
          sessionID: context.sessionID,
        });
      } catch (e: any) {
        return String(e?.message ?? e);
      }
      const job = res?.job ?? {};
      const until = new Date(Number(job.startedAt) + Number(job.ceilingMs));
      const hh = String(until.getHours()).padStart(2, "0");
      const mm = String(until.getMinutes()).padStart(2, "0");
      return `Extended "${job.name ?? args.id}" by ${args.minutes} min — it can now run until ${hh}:${mm} (box time).`;
    },
  },
  delegate_stop: {
    name: "delegate_stop",
    description: [
      "Stop a running background job that THIS session started — with `delegate`, with",
      "`agent_handoff` or with `agent_start_task` — by id. Use it when the work is no",
      "longer wanted or the job is holding a background slot. Aborts the job's opencode",
      "session, marks it `stopped`, frees its slot and delivers a short completion notice",
      "to this session. Its branch always survives, and so does its worktree when it holds",
      "uncommitted work (a clean worktree is removed, as when a job ends). A `queued` job (still waiting for a slot) is simply taken away: it never started, so nothing is posted. Only stops jobs that are currently `running`, paused or queued; a job that",
      "already ended, or that belongs to another session, is refused with the reason, so",
      "stopping twice is harmless. Every part of this conversation (before and after a handoff or a",
      "clear) can stop the conversation's jobs. If the job's session",
      "can't be interrupted the job is NOT marked stopped and you get the error, so it may still",
      "be running: check `delegate_list`. Find the id with `delegate_list`.",
    ].join(" "),
    input: input({
      id: str("The background job id, from `delegate_list` (8-char hex, or `job_` followed by a uuid for a handed-off task)."),
    }),
    async execute(args, context) {
      // a refusal (not yours / not running / gone) is a non-2xx: `call` throws it with the box's own sentence
      const res: any = await call("POST", `/api/delegate/${encodeURIComponent(args.id)}/stop`, { sessionID: context.sessionID, messageID: context.messageID, callID: context.callID });
      if (res?.queued === true) return `Removed queued job "${args.id}". It had not started, so nothing ran and no result will be posted.`;
      return `Stopped background job "${args.id}". Its slot is free.`;
    },
  },
} satisfies Record<string, ToolDef>);

export const tools: ToolDef[] = Object.values(createTools());
