// V2 twin of docs/opencode-tools/box-read.ts → box_read. Thin registrar: POSTs
// `{tool, args}` to manta-server's /api/box-read, which owns the read-only
// history & usage belt (src/server/boxRead.mjs). A failed call does NOT throw:
// it returns the structured failure as JSON (a dropped or unknown verb answers
// what to use instead), so the model reads the reason instead of an exception.

import { authHeaders, serverUrl } from "../lib/server.ts";
import { input, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

// The read verbs this tool offers. Keep in sync with src/server/boxRead.mjs's
// registry (createBoxRead().tools) — plugin-pack.test.mjs fails when they drift.
const BOX_READ_TOOLS =
  "list_sessions, sessions_list, sessions_inspect, sessions_usage, projects_list, projects_inspect, " +
  "read_transcript, search_messages, context_projects, context_search, context_around, context_state, " +
  "session_usage, get_usage, usable_models, usage_stopped, list_models, get_config, git_status, " +
  "git_branch, git_log, session_plan_mode, background_items, describe_tools";

export const tools: ToolDef[] = [
  {
    name: "box_read",
    description: [
      "Read-only view of this box: other sessions' history, what is running, plan usage and git state. Every verb is a read; nothing here changes anything.",
      "list_sessions, sessions_list, sessions_inspect, sessions_usage, projects_list and projects_inspect show what is running (per project and per session: placement, title, cost and token totals);",
      "read_transcript and search_messages read and search chat transcripts;",
      "git_status, git_branch and git_log show a directory's git state;",
      "background_items shows what the background check-ins decided about follow-ups, webhooks, plugin jobs and messages from other sessions, quiet ones included (\"did anything come in about X?\");",
      "list_models, usable_models, get_usage, usage_stopped, session_usage, context_state, session_plan_mode and get_config cover models, plan usage, stopped conversations, per-session cost/context/plan-mode and config.",
      "The passive project-context verbs read opencode's OWN store:",
      "context_projects lists ALL historical sessions (closed/archived/child",
      "included) with observed source ids; context_search returns bounded",
      "newest-first hits (direct source reads, no FTS/ranking index) and",
      "context_around the message neighborhood, both with stable",
      "session/message/part ids. Each returns a {status, coverage, observedAt,",
      "nextCursor, truncated} envelope — status distinguishes ok / invalid_input",
      "/ unsupported / source_unavailable / reference_expired. Filters take",
      "OBSERVED projectId/directory/sessionId (a Manta workspace key is rejected;",
      "project mapping is unmapped).",
      "Use describe_tools {prefix:'sessions_'} (or projects_, context_) for LIVE argument contracts.",
      `Pick \`tool\` from: ${BOX_READ_TOOLS}.`,
      "Pass that tool's arguments as a free-form object in `args`",
      "(e.g. {tool:\"read_transcript\", args:{sessionID:\"ses_...\"}}).",
    ].join(" "),
    input: input({
      tool: str(`The box_read verb to run. One of: ${BOX_READ_TOOLS}.`),
      args: {
        // z.object({}).passthrough() — any keys allowed.
        type: "object",
        properties: {},
        additionalProperties: true,
        description: "Free-form arguments for the chosen verb (depends on the verb).",
      },
    }),
    async execute(args, context) {
      const res = await fetch(`${serverUrl()}/api/box-read`, {
        method: "POST",
        headers: authHeaders(args),
        body: JSON.stringify({
          tool: args.tool,
          args: args.args ?? {},
          sessionID: context?.sessionID,
          directory: context?.directory,
        }),
      });
      const text = await res.text();
      let json: any = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { ok: false, error: text };
      }
      if (!res.ok || json?.ok === false) {
        // Return the structured failure (not a throw): the error text names what to use instead.
        return JSON.stringify({ ...json, ok: false, error: json?.error || `manta-server ${res.status}` });
      }
      return JSON.stringify(json?.data ?? json);
    },
  },
];
