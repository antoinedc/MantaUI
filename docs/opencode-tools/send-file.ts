// manta-native `send_file` tool — global opencode custom tool.
//
// Install on the opencode host (the Linux box that runs manta-server + opencode):
//   mkdir -p ~/.config/opencode/tools
//   cp <repo>/docs/opencode-tools/send-file.ts ~/.config/opencode/tools/send-file.ts
//   cp <repo>/docs/opencode-tools/manta-auth.ts ~/.config/opencode/tools/manta-auth.ts
// then `systemctl --user restart opencode-serve` so opencode re-scans tools/.
//
// This tool is a THIN registrar. It validates the request and POSTs it to
// manta-server (127.0.0.1:8787, same box — no SSH hop). manta-server copies
// the file into ~/.manta-outbox/<sessionID>/ (the workspace-linked artifact
// mailbox). The box's outbox scanner shows an "AI sent you a file" toast ONLY
// when `notify: true` (the user explicitly asked for the file), and only once.
// The tool does NOT move or transform the file itself — the AI
// keeps its working copy; execute() must return promptly.
//
// Durable artifact semantics (reconciled with the old one-shot mailbox):
//   - Workspace-linked under the caller's opencode sessionID.
//   - TTL (default 7 days) — NOT deleted on download; swept when it expires.
//   - Re-downloadable until then.
//   - Stamps the calling opencode `context.messageID` on the artifact so the
//     Artifacts panel's "Jump to message" scrolls to the turn that sent it.
//
// See docs/manta-tools-scheduler.md for the general "manta tools" pattern.

import { tool } from "@opencode-ai/plugin";
import { boxToken, authHeaders } from "./manta-auth";

const MANTA_SERVER = process.env.MANTA_SERVER_URL || "http://127.0.0.1:8787";

// manta-server enforces `Authorization: Bearer <box_token>` on every /api route
// (M1 auth gate — src/server/auth.mjs). These tools run on the SAME box as the
// same user as manta-server, so they read the token straight from the server's
// own auth store (~/.manta/auth.json, 0600). Re-read on every call (one tiny
// local file) so a token rotation never requires an opencode-serve restart.
// MANTA_BOX_TOKEN env overrides for tests/dev.

const z = tool.schema;

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${MANTA_SERVER}${path}`, {
    method,
    headers: authHeaders(body),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { error: text };
  }
  if (!res.ok) {
    throw new Error(json?.error || `manta-server ${res.status}`);
  }
  return json;
}

export const send_file = tool({
  description: [
    "Send a file from this box to the user's machine and record it as a",
    "durable artifact. Use when you generated or produced a file for the user",
    "to keep (a CSV export, a report, a generated image/document). The file is",
    "copied (your working copy is kept) into the workspace-linked mailbox and",
    "shows up in the app's Artifacts panel Files tab for this conversation.",
    "It is NOT announced to the user unless you set notify:true — do that ONLY",
    "when the user explicitly asked you to send / share / give them this file.",
    "Files you save on your own initiative (reports, notes, specs) must NOT",
    "notify; the user finds them in the Artifacts panel. It is NOT deleted",
    "when the user downloads it —",
    "it stays retrievable until it expires (default 7 days, which the user can",
    "override per call), then the box's sweep removes it. Pass the absolute",
    "path to an existing file.",
  ].join(" "),
  args: {
    path: z
      .string()
      .describe(
        "Absolute path to the file to send (e.g. '/tmp/export.csv'). Must be a " +
          "regular file that exists on this box. The basename is used as the " +
          "artifact name the user sees.",
      ),
    ttlHours: z
      .number()
      .optional()
      .describe(
        "Hours until the artifact expires (default 168 = 7 days). " +
          "Set to a higher value for longer-lived artifacts, or 0 to disable expiry.",
      ),
    notify: z
      .boolean()
      .optional()
      .describe(
        "Pop an 'AI sent you a file' notification on the user's devices. " +
          "Default false. Set true ONLY when the user explicitly asked for this " +
          "file in this conversation (e.g. 'send me the CSV'). Never for files " +
          "you decided to produce yourself.",
      ),
  },
  async execute(args, context) {
    const result = await call("POST", "/api/outbox/push", {
      filePath: args.path,
      sessionID: context.sessionID,
      ttlHours: args.ttlHours,
      messageID: context.messageID,
      callID: (context as typeof context & { callID?: string }).callID,
      notify: args.notify === true,
    });
    const ttl =
      result.row?.expiresAt == null
        ? "no expiry"
        : `expires ${new Date(result.row.expiresAt).toISOString()}`;
    return `Sent ${result.row?.name ?? "file"} to the user's machine (${ttl}). It is in the Artifacts panel Files tab for this conversation.`;
  },
});
