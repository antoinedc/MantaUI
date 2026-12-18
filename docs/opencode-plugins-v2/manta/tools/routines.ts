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

const AGENT_HELP =
  "Optional: the slug of one of the user's agents (a slug from the roster) whose role the runs take; each run also gets that agent's brief for the folder's project. Omit for none. On update, null clears it.";
const agentSchema = (): Record<string, unknown> => ({ type: ["string", "null"], description: AGENT_HELP });

const DIRECTORY_HELP =
  "The folder the routine runs in: a project's folder on this box (for example /home/dev/projects/envie). Omit it to use this conversation's folder; a folder that is no project's (Manta's own included) is refused.";

const ITEM_HELP =
  "Optional: the tracker item (its id or #number) of the routine's project that its runs are for. Without one, all runs of the routine share one item the box files for it.";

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
      "replaces it.",
    ].join(" "),
    input: input(
      {
        name: str("Short name, up to 80 characters, e.g. 'Daily analytics digest'."),
        prompt: str("What to do on every run, written to stand alone (a fresh session cannot see this chat)."),
        cron: str(
          "5-field cron in the box's LOCAL time, e.g. '0 9 * * 1-5' = weekdays 9am. At most one run every 15 minutes.",
        ),
        access: oneOf(["read", "edit"], "read (default): file edits blocked. edit: works on its own git branch each run."),
        notify: oneOf(
          ["findings", "always", "failures", "never"],
          "When to notify the user: findings (default), always, failures, never.",
        ),
        icon: oneOf(ICONS, "Glyph shown on the Routines page (default calendar-clock)."),
        memory: str("Facts from this conversation the first run should start knowing (baselines, conventions). Under 60 lines."),
        rollUp: bool(ROLL_UP_HELP),
        agent: agentSchema(),
        directory: str(DIRECTORY_HELP),
        item: str(ITEM_HELP),
      },
      ["access", "notify", "icon", "memory", "rollUp", "agent", "directory", "item"],
    ),
    async execute(args, context) {
      const result = await call("POST", "/api/routines", {
        name: args.name,
        prompt: args.prompt,
        cron: args.cron,
        ...(args.access ? { access: args.access } : {}),
        ...(args.notify ? { notify: args.notify } : {}),
        ...(args.icon ? { icon: args.icon } : {}),
        ...(args.memory ? { memory: args.memory } : {}),
        ...(typeof args.rollUp === "boolean" ? { rollUp: args.rollUp } : {}),
        ...(typeof args.agent === "string" && args.agent ? { agent: args.agent } : {}),
        ...(typeof args.item === "string" && args.item ? { item: args.item } : {}),
        sessionID: context.sessionID,
        directory: typeof args.directory === "string" && args.directory.trim() ? args.directory : context.directory,
      });
      const r = result.routine;
      return `Routine "${r.name}" created. Id ${r.id}. Runs ${r.cron} (box time). Next run: ${when(r.nextRunAt)}. It starts a fresh session each time; results appear on the Routines page.`;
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
          return `• [${r.id}] ${r.name} — ${r.cron}${r.enabled ? "" : " (paused)"} · next ${when(r.nextRunAt)} · last: ${last}${r.rollUp === false ? " · new report each run" : ""}`;
        })
        .join("\n");
    },
  },
  {
    name: "routine_update",
    description:
      "Change a routine (name, prompt, schedule, access, notification policy, icon, rolling updates) or pause/resume it with " +
      "enabled. Get the id from routine_list or from routine_create.",
    input: input(
      {
        id: str("The routine id (8 hex characters)."),
        name: str("New name."),
        prompt: str("New instructions."),
        cron: str("New 5-field cron in the box's LOCAL time (at most one run every 15 minutes)."),
        access: oneOf(["read", "edit"], "read or edit."),
        notify: oneOf(["findings", "always", "failures", "never"], "When to notify the user."),
        icon: oneOf(ICONS, "Glyph shown on the Routines page."),
        enabled: bool("false pauses the routine, true resumes it."),
        rollUp: bool(ROLL_UP_HELP),
        agent: agentSchema(),
        directory: str("Move the routine to another folder: a project's folder on this box (for example /home/dev/projects/envie). Omit to keep it where it is."),
        item: str(ITEM_HELP + " Pass an empty string to clear it."),
      },
      ["name", "prompt", "cron", "access", "notify", "icon", "enabled", "rollUp", "agent", "directory", "item"],
    ),
    async execute(args) {
      const { id, ...patch } = args;
      const result = await call("PATCH", `/api/routines/${encodeURIComponent(id)}`, patch);
      const r = result.routine;
      return `Routine "${r.name}" updated. ${r.enabled ? `Runs ${r.cron} (box time); next run ${when(r.nextRunAt)}.` : "It is paused."}`;
    },
  },
  {
    name: "routine_run",
    description:
      "Run a routine now (it joins the queue and starts when a slot is free). If one is already waiting it is not queued twice.",
    input: input({ id: str("The routine id.") }),
    async execute(args) {
      const result = await call("POST", `/api/routines/${encodeURIComponent(args.id)}/run`);
      return result.alreadyQueued
        ? "That routine is already waiting in line."
        : `Run #${result.run?.seq ?? "?"} ${result.run?.status === "running" ? "started" : "queued"}. Its result will appear on the Routines page.`;
    },
  },
  {
    name: "routine_delete",
    description: "Delete a routine and its run history. Ask the user first unless they clearly asked for it.",
    input: input({ id: str("The routine id.") }),
    async execute(args) {
      const result = await call("DELETE", `/api/routines/${encodeURIComponent(args.id)}`);
      return result.deleted ? `Deleted routine ${args.id}.` : `No routine with id ${args.id}.`;
    },
  },
  {
    name: "routine_report",
    description:
      "ONLY inside a routine run: file the run's result. Call it exactly once, as your last action. " +
      "outcome 'findings' when something deserves the user's attention, otherwise 'nothing'. " +
      "`memory` is the COMPLETE updated notes for the next run (baselines, what you are watching, " +
      "what to ignore; under 60 lines; not a list of open issues: file each actionable finding with tracker_file, and this report links the items you filed); omit it to keep the notes unchanged. " +
      "If your prompt lists reports the user hasn't read, your report replaces them: cover what is new, still open and resolved. " +
      "`items` lists the separate problems you found (at most 20): a short stable key per problem (reuse the key your prompt lists for the same problem), a title, an optional detail and a status " +
      "'new', 'still-open' or 'resolved'. Only problems the project chat has not been told about are sent to it.",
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
      },
      ["body", "memory", "items"],
    ),
    async execute(args, context) {
      await call("POST", "/api/routines/report", {
        sessionID: context.sessionID,
        outcome: args.outcome,
        title: args.title,
        summary: args.summary,
        ...(args.body ? { body: args.body } : {}),
        ...(typeof args.memory === "string" ? { memory: args.memory } : {}),
        ...(Array.isArray(args.items) ? { items: args.items } : {}),
      });
      return "Report filed.";
    },
  },
];
