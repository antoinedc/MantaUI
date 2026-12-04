// manta-native `box_read` tool — a global opencode custom tool.
//
// Install on the opencode host (the Linux box that runs manta-server + opencode):
//   mkdir -p ~/.config/opencode/tools
//   cp <repo>/docs/opencode-tools/box-read.ts ~/.config/opencode/tools/box-read.ts
//   cp <repo>/docs/opencode-tools/manta-auth.ts ~/.config/opencode/tools/manta-auth.ts
// then `systemctl --user restart opencode-serve` so opencode re-scans tools/.
// A copy, never a symlink — opencode resolves a tool's imports relative to the
// file's REAL path, so a symlink back into the repo (no node_modules) fails
// with `Cannot find module '@opencode-ai/plugin'` and the tool silently never
// registers.
//
// This is a THIN registrar: `execute` POSTs `{tool, args}` to
// manta-server's /api/box-read (same box, no SSH hop) and returns the read
// result. Every verb is deterministic and read-only — see src/server/boxRead.mjs,
// which owns the engine (it reuses tmux, opencode, usage, messageSearch, local,
// stoppedStore; nothing is reimplemented).

import { tool } from "@opencode-ai/plugin";
import { boxToken, authHeaders } from "./manta-auth";

const MANTA_SERVER = process.env.MANTA_SERVER_URL || "http://127.0.0.1:8787";

// The read verbs this tool offers. Keep in sync with src/server/boxRead.mjs's
// registry (createBoxRead().tools) — plugin-pack.test.mjs fails when they drift.
const BOX_READ_TOOLS =
  "list_sessions, sessions_list, sessions_inspect, sessions_usage, projects_list, projects_inspect, " +
  "read_transcript, search_messages, context_projects, context_search, context_around, context_state, " +
  "session_usage, get_usage, usable_models, usage_stopped, list_models, get_config, git_status, " +
  "git_branch, git_log, session_plan_mode, describe_tools";

export const box_read = tool({
  description: [
    "Read-only view of this box: other sessions' history, what is running, plan usage and git state. Every verb is a read; nothing here changes anything.",
    "list_sessions, sessions_list, sessions_inspect, sessions_usage, projects_list and projects_inspect show what is running (per project and per session: placement, title, cost and token totals);",
    "read_transcript and search_messages read and search chat transcripts;",
    "git_status, git_branch and git_log show a directory's git state;",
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
    "Project facts are not here: read them with knowledge_search and record them with knowledge_note; to raise a blocker use notify with urgent:true.",
    `Pick \`tool\` from: ${BOX_READ_TOOLS}.`,
    "Pass that tool's arguments as a free-form object in `args`",
    "(e.g. {tool:\"read_transcript\", args:{sessionID:\"ses_...\"}}).",
  ].join(" "),
  args: {
    tool: tool.schema
      .string()
      .describe(`The box_read verb to run. One of: ${BOX_READ_TOOLS}.`),
    args: tool.schema
      .object({})
      .passthrough()
      .describe("Free-form arguments for the chosen verb (depends on the verb)."),
  },
  async execute(args, context) {
    const res = await fetch(`${MANTA_SERVER}/api/box-read`, {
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
    let json = {};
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
});
