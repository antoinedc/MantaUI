// V2-only tool (no V1 twin): deliver → POST /api/artifacts/deliver. Thin registrar over the box: the box verifies this exact running call
// (the call id is sent), binds the producing session to its project, item and run, and records the artifact. Work modes W6, spec
// docs/superpowers/specs/2026-12-18-work-modes-backend.md §2.4.

// class-2 (BET-1460): the box's refusal goes straight back to the model (lib/server.ts throws it with the message), so it can act on it.
import { call as serverCall } from "../lib/server.ts";
import { arr, bool, input, obj, oneOf, posInt, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const createTools = (call = serverCall) => ({
  deliver: {
    name: "deliver",
    description: [
      "Hand the person something they asked for as a deliverable, instead of leaving it in the chat: text to paste, a document to read, a link",
      "or a file. It lands in their Ready list and in the project's Artifacts. When the founder asks for text to paste or a document to read,",
      "deliver it with this tool and mention it in one sentence; don't also paste it into your reply.",
      "kind 'text' is short text to copy (a message, a snippet, notes; up to 64 KB, in `body`). kind 'report' is a document to read (up to",
      "256 KB, in `body`, markdown). kind 'link' is an https address in `url`. kind 'file' is a file inside this conversation's folder, in `path`",
      "(absolute or relative to the folder). kind 'page' is a standalone HTML document, an .html file inside this conversation's folder, in `path`",
      "(up to 5 MB): it opens inside Manta, in a locked frame with no network, so put everything inline (data, SVG, CSS; no CDN, no web fonts, no fetch).",
      "Use the width: set comparisons side by side in a layout that adapts to it.",
      "Mockups, prototypes, charts and research write-ups go through this tool, as a 'page' (visual or interactive) or a 'report' (text); use `serve_page`",
      "only when the person asks for a public link. A research write-up (what you found, with its sources) is a 'report', or a 'page' when a table or chart says it better: never a loose .md file in the worktree",
      "and not only in the chat. If you researched it, call research_library_save first: when this task saved a library entry, the box links the report to it (the row reads 'Research · N sources', and the",
      "Read panel shows the entry's findings, quotes and age). kind 'file' stays for real files (a CSV, a zip, an image, a build), not for write-ups. To ask for feedback on a spot of a page, mark its element with `data-feedback=\"<stable id>\"` and",
      "`data-feedback-ask=\"<the question>\"`: in the page's notes the person sees each marked spot dashed and numbered, with your question over the box where they write, and they can add a note anywhere else too, typed or spoken.",
      "Their notes reach you as ONE message (a new round, or a steer while you run) that lists each note with its spot id and your question (or 'free pin'), the element, their words (or the transcript of a voice note with its audio link),",
      "under the page's title, version and artifact id. Keep the same ids on the same elements when you deliver a new version (the same title): that is how their notes find their spot again;",
      "a note whose id and text are gone shows as 'not placed'. Deliver the next version with the same title.",
      "When a page has a switcher (states, themes, widths), declare its controls: put `data-manta-control=\"<name>\"` on the <select>, or on each option button with `data-manta-value` (a single action button takes no value);",
      "put `data-manta-shows=\"<result>\"` on each <option> or button and `data-result=\"<result>\"` on the element that is then visible (names: a-z, 0-9, -).",
      "Only for options a script fills, controls a script draws, or a prerequisite, add `<script type=\"application/json\" id=\"manta-views\">{\"v\":1,\"choices\":{\"state\":{\"label\":\"State\",\"values\":{\"full\":{\"label\":\"Limit reached\",\"shows\":\"s-full\"}}}},\"actions\":{\"retry\":{\"when\":{\"state\":\"error\"},\"shows\":\"s-ok\"}}}</script>`. The answer lists what was read.",
      "When you build the person's numbered changes, put `data-feedback=\"<keep_id>\"` on each changed element that is still there, and use `answers` to say why something was not built as asked.",
      "Two or more designs side by side: put each in an element with `data-manta-board=\"<name>\"`, all in one row element inside `<div data-manta-canvas>`, which gets no other styling; the row wraps by its own CSS. The answer says what was read.",
      "Diagrams: when what you explain has a fork, a loop, or three or more parts that talk to each other, draw one in the page without being asked (never for a simple answer). Write Mermaid text, one connected flow each, and draw it while authoring with",
      "`npx -y mermaid@13.0.0 render flow.mmd --format svg > wide.svg`: a wide drawing (`graph LR`, viewBox at most about 1200 wide) and a phone one (`graph TD`, at most 420; split per flow if wider). Paste the SVG inline, show the wide one only where it is drawn at 85% or more of its size and the phone one below that,",
      "set the tool's `--mermaid-*` variables on the wrapper from the page's own colours (light and dark), keep its font, give each <svg> an `aria-label` describing it, check it has no <script>, foreignObject, address or `id` attribute, and put no `data-feedback` on a diagram's boxes.",
      "Inside a routine run, a page you deliver is shown inside that run's report (after its summary, sized to its content), with 'numbers as of <time>' in",
      "its header taken from when you delivered it: collect the numbers first, bake them into the page (inline SVG / CSS, no fetch), deliver it, then call",
      "routine_report as usual (the report's text stays complete without the page). It is not a second item in Ready.",
      "`title` (1-120 characters) names it; delivering the same title again replaces the earlier version (the person can still open the earlier ones).",
      "Fill in `changes` (1-300 characters, plain text) whenever you deliver the same title again: what is different from the previous version and where to look.",
      "The person reads it above the page, so name the places that changed, in words the person reading the page would use. Don't write it inside the page.",
      "for_user defaults to true; set it false for working material the person didn't ask for (logs, review screenshots): it is kept in",
      "Artifacts but not announced as ready. Only for something the person should use; your progress and results go in your normal reply.",
    ].join(" "),
    input: input(
      {
        kind: oneOf(["text", "report", "link", "file", "page"], "What is delivered: text, report, link, file or page."),
        title: str("A short name for it (1-120 characters)."),
        body: str("The text (kind 'text', up to 64 KB) or the markdown document (kind 'report', up to 256 KB)."),
        url: str("An https address (kind 'link')."),
        path: str("A file inside this conversation's folder, absolute or relative to it (kind 'file'); for kind 'page', an .html file there (up to 5 MB)."),
        for_user: bool("Default true. False for working material the person didn't ask for: kept in Artifacts, not announced as ready."),
        changes: str("What is different from the previous version and where to look (1-300 characters, plain text). For every delivery of a title already delivered; ignored on a first version."),
        answers: arr(obj({ n: posInt("The change's number."), text: str("Plain text, at most 300 characters.") }, ["n", "text"]), "Kind 'page' only: at most 100."),
      },
      ["body", "url", "path", "for_user", "changes", "answers"],
    ),
    async execute(args, context) {
      // exactly the arguments the model gave: the box compares them with the running call's own input
      const result = await call("POST", "/api/artifacts/deliver", {
        ...args,
        sessionID: context.sessionID,
        messageID: context.messageID,
        callID: context.callID,
      });
      const unsaid = result.noChanges ? ' The person sees no "what changed" for this version: pass `changes` next time.' : "";
      const controls = result.controls ? `\n${result.controls}` : "";
      const boards = result.boards ? `\n${result.boards}` : "";
      const dropped = result.answersDropped ? `\n${result.answersDropped}` : "";
      return `Delivered "${result.title ?? args.title}" (${result.id}). It is in the person's Ready list and the project's Artifacts.${unsaid} Mention it in one sentence.${controls}${boards}${dropped}`;
    },
  },
} satisfies Record<string, ToolDef>);

export const tools: ToolDef[] = Object.values(createTools());
