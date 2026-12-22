// manta-native `widget_show` tool — global opencode custom tool.
//
// Install on the opencode host (the Linux box that runs manta-server + opencode):
//   mkdir -p ~/.config/opencode/tools
//   cp <repo>/docs/opencode-tools/widget.ts ~/.config/opencode/tools/widget.ts
//   cp <repo>/docs/opencode-tools/manta-auth.ts ~/.config/opencode/tools/manta-auth.ts
// then `systemctl --user restart opencode-serve` so opencode re-scans tools/.
//
// This tool is a THIN registrar. It validates the request and POSTs it to
// manta-server (127.0.0.1:8787, same box — no SSH hop), which stores the HTML
// under ~/.manta/widgets/<id>/ and serves it from /widgets/<id> under the
// box's own hostname, then announces it to the clients on the bus. The tool
// does NOT sleep, poll, or do any work — execute() returns promptly.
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

export const widget_show = tool({
  description: [
    "Show a small piece of HTML inline in the chat: a chart, a table, a quick mockup. You author a FULL, ",
    "self-contained standalone HTML document (a single <html> document with ",
    "everything it needs inline — CSS, JS, chart libraries all embedded, ",
    "because it has NO network access and cannot fetch anything: bake the data in). ",
    "The card grows to fit your content's height (height is only a STARTING size, so the chat ",
    "does not jump while it loads). Design the page to size itself (natural height, ",
    "no html,body{height:100%} tricks, no inner scrollbar). ",
    "Choose width from the content: one small chart or a short list ≈520; several charts, ",
    "before/after, a comparison or a many-column table 900-1100, side by side, so it fits ",
    "in ~300 px without Show all; long text stays narrow enough to read. The real width is ",
    "unknown (narrow window, side panel, phone), so adapt, e.g. ",
    "display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr)); never ",
    "fixed pixel columns or page-level sideways scroll. Most important first: the bottom may fold. ",
    "In the chat it is shown up to about 300 px tall; taller content is folded behind ",
    "Show all, which expands it in place, and the person can open it large with the ",
    "expand button. It stays with the conversation as long as the conversation exists ",
    "(pass ttlHours only for a shorter life). It runs sandboxed in an opaque origin with ",
    "no network (connect-src 'none') and no same-origin, so it can never read the user's ",
    "box token or exfiltrate data. Links in it open in the browser on a click. ",
    "Use widget_show for a quick visual that belongs in the answer; for something the ",
    "person should keep, review or share (a mockup, a report with a chart), use the deliver ",
    "tool with kind page. A routine that wants a chart in its report delivers it as a page ",
    "during the run. widget_show returns promptly.",
  ].join(" "),
  args: {
    html: z
      .string()
      .describe(
        "The full standalone HTML document for the widget (its own <html> " +
          "document). Everything must be inline — CSS in <style>, JS in " +
          "<script>, and any chart/library code embedded directly, because " +
          "the widget has no network access and nothing external can be " +
          "fetched or loaded.",
      ),
    title: z.string().optional().describe("Optional short label for the widget."),
    width: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Preferred card width in px in the chat (never wider than the chat column; default 520). Pass height too.",
      ),
    height: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Starting height in px, so the chat does not jump while the snippet loads. Only a starting size: the card takes the content's own height (folded past about 300 px).",
      ),
    aspectRatio: z
      .number()
      .positive()
      .optional()
      .describe(
        "Starting aspect ratio (width/height) for when exact px are unknown. Only a starting size, like width/height.",
      ),
    ttlHours: z
      .number()
      .optional()
      .describe(
        "Hours until the snippet expires. Leave it out: a snippet is kept as long as its conversation exists. 0 also means no expiry.",
      ),
  },
  async execute(args, context) {
    const result = await call("POST", "/api/widgets", {
      html: args.html,
      title: args.title,
      width: args.width,
      height: args.height,
      aspectRatio: args.aspectRatio,
      ttlHours: args.ttlHours,
      sessionID: context.sessionID,
      messageID: context.messageID,
    });
    return `Widget registered at ${result.url}.`;
  },
});
