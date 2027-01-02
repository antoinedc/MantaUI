// Routines — recurring work whose every run starts a fresh headless session
// (docs/superpowers/specs/2026-10-30-routines-design.md §5.3). Thin registrars:
// manta-server owns the durable store, the queue and the runs (src/server/routines.mjs);
// execute() returns promptly. `routine_report` is only meaningful inside a routine run.

import { call } from "../lib/server.ts";
import { arr, bool, input, noInput, obj, oneOf, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

const ICONS = ["calendar-clock", "chart", "bug", "alert", "package", "book", "tag", "shield"];

const ROLL_UP_HELP =
  "true (default): while the user hasn't read the last report, each run receives the unread reports and its report replaces them, so the user reads one up-to-date report. false: every run adds its own report.";

const KIND_HELP =
  "What the routine is for. 'digest': a recurring report the user asked to read (a daily pulse, a quality digest); every report with findings reaches the user's Ready list. " +
  "'watch': a check that informs a later decision (a shadow or canary period, 'check again in a week'); its runs stay in the routine's history and reach Ready only when " +
  "a run reports that it tripped its threshold or reached its conclusion (routine_report `escalate`). For a watch, write into the routine's `prompt` the threshold that should reach " +
  "the user and the end condition (when the watch is over): each run is told it is a watch, but only your prompt says when to escalate. " +
  "Who creates the routine does not decide this, its purpose does: choose it every time. Omitted, it defaults to 'digest'.";

const ESCALATE_HELP =
  "Only for a routine of kind 'watch': say that this run should reach the user. 'threshold': a limit you were told to watch was crossed (act now). " +
  "'conclusion': the watch has run its course and this report is its result, even when the result is good news (file it with outcome 'findings'). " +
  "Omit it on every other run: a watch run without it is kept in the routine's history, already marked read: it is not put in front of the user and sends no notification. " +
  "Goes with outcome 'findings' only. A digest ignores it.";

const AGENT_HELP =
  "Optional: the slug of one of the user's agents (a slug from the roster) whose role the runs take; each run also gets that agent's brief for the folder's project. Omit for none. On update, null clears it.";
const agentSchema = (): Record<string, unknown> => ({ type: ["string", "null"], description: AGENT_HELP });

const MODEL_HELP =
  "The model this will run on, as provider/model. Choose it for what the work is (model_list shows what you can use). It is saved and shown to the user.";

const DIRECTORY_HELP =
  "The folder the routine runs in: a project's folder on this box (for example /home/dev/projects/envie). Omit it to use this conversation's folder; a folder that is no project's (Manta's own included) is refused.";

const ITEM_HELP =
  "Optional: the tracker item (its id or #number) of the routine's project that its runs are for. Without one, all runs of the routine share one item the box files for it.";

const ON_BOX_HELP =
  "true: every run happens on Manta's own box. Set it true when the routine needs files, logins, lists of what was already sent or databases that exist only on the box. " +
  "false: a run may be given another machine, with only a checkout of the project. A run there that finds it needs the box is done again on the box, and the routine then stays there.";

const when = (ms: unknown): string =>
  typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toLocaleString() : "not scheduled";

export const tools: ToolDef[] = [
  {
    name: "routine_create",
    description: [
      "Create a ROUTINE: recurring work that starts a brand-new, independent session each time it",
      "runs and reports back (daily reports, weekly triage, 'every weekday at 9 summarize analytics').",
      "Use it when the user wants recurring work whose runs should NOT depend on this conversation.",
      "Use `schedule_create` instead for check-ins that must continue THIS conversation (deploy",
      "polling, reminders). Convert the user's timing into a 5-field cron expression in the box's",
      "LOCAL time (minute hour day-of-month month day-of-week). The minimum interval is 15 minutes;",
      "faster checks belong in a follow-up (`schedule_create`). Write `prompt` for someone starting",
      "fresh each time: spell out what to look at and what to report. `memory` is what this",
      "conversation already established (baselines, names, conventions) so the first run starts",
      "informed; every run reads the routine's memory and updates it. access 'read' (default) blocks",
      "file edits; 'edit' lets each run work on its own git branch. By default (`rollUp`) a run that",
      "finds the user's last report still unread receives it and writes one up-to-date report that",
      "replaces it. Always choose `kind`: 'digest' for a recurring report the user asked to read;",
      "'watch' for a check that informs a later decision (a shadow or canary period, 'check again in",
      "a week'), whose runs reach the user only when one trips a threshold or reaches its conclusion;",
      "for a watch, write the threshold and the end condition into `prompt`. If you omit it the routine is a digest.",
      "From a project's chat, task or routine, a routine can be made, changed, run or deleted in that project only.",
    ].join(" "),
    input: input(
      {
        name: str("Short name, up to 80 characters, e.g. 'Daily analytics digest'."),
        prompt: str("What to do on every run, written to stand alone (a fresh session cannot see this chat)."),
        cron: str(
          "5-field cron in the box's LOCAL time, e.g. '0 9 * * 1-5' = weekdays 9am. At most one run every 15 minutes.",
        ),
        access: oneOf(["read", "edit"], "read (default): file edits blocked. edit: works on its own git branch each run."),
        kind: oneOf(["digest", "watch"], KIND_HELP),
        notify: oneOf(
          ["findings", "always", "failures", "never"],
          "When to notify the user: findings (default), always, failures, never.",
        ),
        icon: oneOf(ICONS, "Glyph shown on the Routines page (default calendar-clock)."),
        memory: str("Facts from this conversation the first run should start knowing (baselines, conventions). Under 60 lines."),
        rollUp: bool(ROLL_UP_HELP),
        agent: agentSchema(),
        model: str(MODEL_HELP + " Required unless `agent` is set (then the runs use that agent's model)."),
        directory: str(DIRECTORY_HELP),
        item: str(ITEM_HELP),
        onBox: bool(ON_BOX_HELP + " Omitted: false for a routine with access edit and an agent, true for a read-only one or one with no agent."),
      },
      ["access", "kind", "notify", "icon", "memory", "rollUp", "agent", "model", "directory", "item", "onBox"],
    ),
    async execute(args, context) {
      const result = await call("POST", "/api/routines", {
        name: args.name,
        prompt: args.prompt,
        cron: args.cron,
        ...(args.kind ? { kind: args.kind } : {}),
        ...(args.access ? { access: args.access } : {}),
        ...(args.notify ? { notify: args.notify } : {}),
        ...(args.icon ? { icon: args.icon } : {}),
        ...(args.memory ? { memory: args.memory } : {}),
        ...(typeof args.rollUp === "boolean" ? { rollUp: args.rollUp } : {}),
        ...(typeof args.agent === "string" && args.agent ? { agent: args.agent } : {}),
        ...(args.model ? { model: args.model } : {}),
        ...(typeof args.item === "string" && args.item ? { item: args.item } : {}),
        ...(typeof args.onBox === "boolean" ? { onBox: args.onBox } : {}),
        sessionID: context.sessionID,
        directory: typeof args.directory === "string" && args.directory.trim() ? args.directory : context.directory,
      });
      const r = result.routine;
      return `Routine "${r.name}" created as a ${r.kind}. Id ${r.id}. Runs ${r.cron} (box time). Next run: ${when(r.nextRunAt)}. It starts a fresh session each time; results appear on the Routines page.`;
    },
  },
  {
    name: "routine_list",
    description: "List the user's routines (id, name, schedule, enabled, next run, last result).",
    input: noInput(),
    async execute() {
      const result = await call("GET", "/api/routines");
      const rows = result.routines ?? [];
      if (rows.length === 0) return "No routines yet.";
      return rows
        .map((r: any) => {
          const last = r.lastRun ? `${r.lastRun.status}${r.lastRun.title ? ` — ${r.lastRun.title}` : ""}` : "never run";
          return `• [${r.id}] ${r.name} (${r.kind ?? "digest"}) — ${r.cron}${r.enabled ? "" : " (paused)"} · next ${when(r.nextRunAt)} · last: ${last}${r.rollUp === false ? " · new report each run" : ""}`;
        })
        .join("\n");
    },
  },
  {
    name: "routine_update",
    description:
      "Change a routine (name, prompt, schedule, access, kind, notification policy, icon, rolling updates) or pause/resume it with " +
      "enabled. `kind` switches it between 'digest' (a recurring report the user reads) and 'watch' (a check that informs a later decision; " +
      "its runs reach the user only on a threshold or a conclusion): change it when the routine's purpose changes or the user asks. " +
      "Get the id from routine_list or from routine_create.",
    input: input(
      {
        id: str("The routine id (8 hex characters)."),
        name: str("New name."),
        prompt: str("New instructions."),
        cron: str("New 5-field cron in the box's LOCAL time (at most one run every 15 minutes)."),
        access: oneOf(["read", "edit"], "read or edit."),
        kind: oneOf(["digest", "watch"], KIND_HELP.replace(" Omitted, it defaults to 'digest'.", " Omit to keep the current kind.")),
        notify: oneOf(["findings", "always", "failures", "never"], "When to notify the user."),
        icon: oneOf(ICONS, "Glyph shown on the Routines page."),
        enabled: bool("false pauses the routine, true resumes it."),
        rollUp: bool(ROLL_UP_HELP),
        agent: agentSchema(),
        model: { type: ["string", "null"], description: MODEL_HELP + " Omit to keep it. null clears it, only for a routine that has an agent." },
        directory: str("Move the routine to another folder: a project's folder on this box (for example /home/dev/projects/envie). Omit to keep it where it is."),
        item: str(ITEM_HELP + " Pass an empty string to clear it."),
        onBox: bool(ON_BOX_HELP + " A routine that is read-only or has no agent, or was made before this setting, stays on the box until you set false."),
      },
      ["name", "prompt", "cron", "access", "kind", "notify", "icon", "enabled", "rollUp", "agent", "model", "directory", "item", "onBox"],
    ),
    async execute(args, context) {
      const { id, ...patch } = args;
      const result = await call("PATCH", `/api/routines/${encodeURIComponent(id)}`, { ...patch, sessionID: context.sessionID });
      const r = result.routine;
      return `Routine "${r.name}" updated. ${r.enabled ? `Runs ${r.cron} (box time); next run ${when(r.nextRunAt)}.` : "It is paused."}`;
    },
  },
  {
    name: "routine_run",
    description:
      "Run a routine now (it joins the queue and starts when a slot is free). If one is already waiting it is not queued twice.",
    input: input({ id: str("The routine id.") }),
    async execute(args, context) {
      const result = await call("POST", `/api/routines/${encodeURIComponent(args.id)}/run`, { sessionID: context.sessionID });
      return result.alreadyQueued
        ? "That routine is already waiting in line."
        : `Run #${result.run?.seq ?? "?"} ${result.run?.status === "running" ? "started" : "queued"}. Its result will appear on the Routines page.`;
    },
  },
  {
    name: "routine_delete",
    description: "Delete a routine and its run history. Ask the user first unless they clearly asked for it.",
    input: input({ id: str("The routine id.") }),
    async execute(args, context) {
      const result = await call("DELETE", `/api/routines/${encodeURIComponent(args.id)}`, { sessionID: context.sessionID });
      return result.deleted ? `Deleted routine ${args.id}.` : `No routine with id ${args.id}.`;
    },
  },
  {
    name: "routine_mark_read",
    description:
      "Mark given routine runs' reports as read for the user: only when the user asks for it, or for reports that need nothing from them. " +
      "Only Manta, in a chat it leads; a project's chat can mark its own project's runs only. There is no 'all': name each run id.",
    input: input({
      runIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 50, description: "The ids of the runs to mark read, at most 50." },
    }),
    async execute(args, context) {
      let res: any;
      try {
        res = await call("POST", "/api/routines/mark-read", {
          sessionID: context.sessionID,
          messageID: context.messageID,
          callID: context.callID,
          runIds: args.runIds,
        });
      } catch (e: any) {
        return `Not marked: ${e?.message ?? e}`;
      }
      if (res?.ok !== true) return `Not marked: ${res?.error ?? "the request was refused"}`;
      const line = (label: string, ids: string[]) => (ids.length ? `${label}: ${ids.join(", ")}` : null);
      return [
        res.marked.length ? line("Marked read", res.marked) : "Nothing was marked read.",
        line("Already read", res.alreadyRead),
        line("Not ended yet, so not marked", res.notEnded),
        line("Not found", res.notFound),
      ].filter(Boolean).join("\n");
    },
  },
  {
    name: "routine_report",
    description:
      "ONLY inside a routine run: file the run's result. Call it exactly once, as your last action. " +
      "outcome 'findings' when something deserves the user's attention, otherwise 'nothing'. " +
      "`memory` is the COMPLETE updated notes for the next run (baselines, what you are watching, " +
      "what to ignore; under 60 lines; not a list of open issues: file the findings worth an item with tracker_file (its description says which), and this report links the items you filed); omit it to keep the notes unchanged. " +
      "If your prompt lists reports the user hasn't read, your report replaces them: cover what is new, still open and resolved. " +
      "`items` lists the separate problems you found (at most 20): a short stable key per problem (reuse the key your prompt lists for the same problem), a title, an optional detail and a status " +
      "'new', 'still-open' or 'resolved'. Only problems the project chat has not been told about are sent to it. " +
      "In a routine of kind 'watch', `escalate` decides whether this run reaches the user at all (see its description); without it the run is only recorded.",
    input: input(
      {
        outcome: oneOf(["findings", "nothing"], "findings if anything deserves the user's attention, otherwise nothing."),
        title: str("One line, at most 160 characters."),
        summary: str("One or two sentences, at most 400 characters."),
        body: str("Optional markdown bullets with the details."),
        memory: str("The complete updated notes for the next run. Omit to keep them unchanged."),
        items: arr(
          obj(
            {
              key: str("A short, stable key for this problem, at most 80 characters."),
              title: str("One line, at most 160 characters."),
              detail: str("Optional, at most 400 characters."),
              status: oneOf(["new", "still-open", "resolved"], "Whether the problem is new, still open from an earlier run, or gone."),
            },
            ["key", "title", "status"],
          ),
          "The separate problems found, at most 20.",
        ),
        escalate: oneOf(["threshold", "conclusion"], ESCALATE_HELP),
        needsBox: str(
          "ONLY when this run is on a separate machine and needs something that exists only on Manta's box: say what, at most 400 characters. " +
            "Nothing else you send is shown or kept; the run is done again on the box, and so are later runs. Never report 'nothing' for what you couldn't check.",
        ),
      },
      ["body", "memory", "items", "escalate", "needsBox"],
    ),
    async execute(args, context) {
      const filed = await call("POST", "/api/routines/report", {
        sessionID: context.sessionID,
        outcome: args.outcome,
        title: args.title,
        summary: args.summary,
        ...(args.body ? { body: args.body } : {}),
        ...(typeof args.memory === "string" ? { memory: args.memory } : {}),
        ...(Array.isArray(args.items) ? { items: args.items } : {}),
        ...(args.escalate ? { escalate: args.escalate } : {}),
        ...(args.needsBox ? { needsBox: args.needsBox } : {}),
      });
      return filed?.rerun ? "Noted: this run will be done again on Manta's box. Stop here." : "Report filed.";
    },
  },
];
