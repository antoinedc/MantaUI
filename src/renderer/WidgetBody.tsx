// WidgetBody.tsx — the inline HTML card of a chat transcript (a `widget_show` snippet).
//
// It is the one inline HTML component (`work/InlineHtml.tsx`, HTML artifacts step 2) in its chat variant; it used to be a fixed-size ToolCard. What stays from the old card, and is pinned by its tests:
//   - the iframe is `sandbox="allow-scripts"` and nothing more, `src` and NEVER `srcdoc`, the box serves the widget with its own CSP (`connect-src 'none'`): all of that is `work/PageFrame.tsx`;
//   - links open in the browser on a real click only (the same frame guard and trusted-click gate as pages);
//   - the agent's width / height are only a STARTING size now: the card grows to its content, capped at about 300 px, with Show all / Show less in place and ⤢ over the main section.
// There is no "sandboxed · no network" line any more (the lock is enforced, not labelled).
//
// The transcript's pin-to-bottom needs nothing from here: the card changes its own height and the transcript's follow state (Transcript.tsx `stickToTail`) keeps a reader at the bottom at the bottom.
// Memoized: the store keeps a stable per-message entry reference, so a keystroke in the composer re-renders ChatPanel but not this leaf (which would reload its iframe).

import { memo } from "react";
import { type WidgetEntry } from "./chatUtils";
import { Loader2 } from "lucide-react";
import { boxStyle, DegradedBox, TILE_CLS } from "./inlineEmbed";
import { InlineHtml } from "./work/InlineHtml";

export const WidgetBody = memo(function WidgetBody({ entry }: { entry: WidgetEntry }) {
  const { meta, state } = entry;
  const title = meta.title ?? "Snippet";
  if (state === "ready" && meta.url) {
    return <InlineHtml src={meta.url} title={title} variant="chat" start={meta} without="message" />;
  }
  if (state === "failed" || state === "expired") {
    return <DegradedBox label="This didn’t load. The message is complete without it." dims={meta} />;
  }
  // pending — the starting box with a spinner
  return (
    <div className={TILE_CLS} style={boxStyle(meta)} data-media-box>
      <Loader2 className="animate-spin text-text-faint" size={18} aria-hidden="true" />
    </div>
  );
});
