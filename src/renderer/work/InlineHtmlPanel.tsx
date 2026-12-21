// The big view of inline HTML (HTML artifacts step 2): ⤢ on a chat snippet or a report's page opens it directly OVER THE WHOLE MAIN SECTION, the same as an expanded page, with only × (a locked `Sheet`: no Expand /
// Collapse, so it is never shown in the small side panel). × returns to the chat or the report. The frame is the same locked frame as everywhere; it gets no versions, Comment or Share (those are for pages).

import { useRef } from "react";
import { closeInlineHtml, useOpenInline, type OpenInline } from "./inlineHtmlStore";
import { PageFrame } from "./PageFrame";
import { Sheet } from "./Sheet";

/** The viewer. App mounts it once. */
export function InlineHtmlPanel() {
  const opened = useOpenInline();
  // the heading and the frame stay while the panel slides out
  const last = useRef<OpenInline | null>(null);
  if (opened) last.current = opened;
  const what = opened ?? last.current;
  return (
    <Sheet open={opened != null} onClose={closeInlineHtml} title={what?.title ?? ""} subtitle={what?.meta} testId="wm-inline-view" locked>
      {what ? (
        <div className="wm-pagecol">
          <div className="wm-pview">
            <PageFrame src={what.src} title={what.title} />
          </div>
        </div>
      ) : null}
    </Sheet>
  );
}
