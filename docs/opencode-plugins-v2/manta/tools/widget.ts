// V2 twin of docs/opencode-tools/widget.ts → widget_show. Thin registrar over
// POST /api/widgets. The declared width/height is only a STARTING size: the card
// grows to the content (HTML artifacts step 2, see the description).

import { call } from "../lib/server.ts";
import { input, num, posInt, posNum, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "widget_show",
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
    input: input(
      {
        html: str(
          "The full standalone HTML document for the widget (its own <html> " +
            "document). Everything must be inline — CSS in <style>, JS in " +
            "<script>, and any chart/library code embedded directly, because " +
            "the widget has no network access and nothing external can be " +
            "fetched or loaded.",
        ),
        title: str("Optional short label for the widget."),
        width: posInt(
          "Preferred card width in px in the chat (never wider than the chat column; default 520). Pass height too.",
        ),
        height: posInt(
          "Starting height in px, so the chat does not jump while the snippet loads. Only a starting size: the card takes the content's own height (folded past about 300 px).",
        ),
        aspectRatio: posNum(
          "Starting aspect ratio (width/height) for when exact px are unknown. Only a starting size, like width/height.",
        ),
        ttlHours: num("Hours until the snippet expires. Leave it out: a snippet is kept as long as its conversation exists. 0 also means no expiry."),
      },
      ["title", "width", "height", "aspectRatio", "ttlHours"],
    ),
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
  },
];
