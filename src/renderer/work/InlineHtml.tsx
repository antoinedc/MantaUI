// The inline HTML component (HTML artifacts step 2, spec §I; mockups `transcript.html` and `report-funnel.html`): HTML shown in place, in a chat transcript (a `widget_show` snippet) and in a routine report (a page the run
// delivered). It replaces today's fixed-size widget card.
//
//   - A card: a header (title, a short meta such as "numbers as of 09:02", ⤢) over the locked frame (`PageFrame`: `<iframe src sandbox="allow-scripts">`, never `srcdoc`, the link gate, the widget CSP on the box's side).
//     No "sandboxed" or "no network" line anywhere (the lock is enforced, not labelled).
//   - Auto-height. The frame says its content's height (`{ height }`, only from its own window, bounded: `pageView.heightFromFrameMessage`). Until it has, the card keeps the agent's starting size, so the transcript does not
//     jump while it loads; after it, the card is the content's height, capped (`CAP`: ~300 px in a chat, a little taller in a report). Past the cap the card is clipped with a fade and a Show all, which expands it IN PLACE (the
//     transcript or the report grows); Show less folds it back. The cap is applied here whatever the page claims, and again in CSS.
//   - ⤢ opens the content over the whole main section (`InlineHtmlPanel`: only ×, never the side panel).
//   - A frame that loaded and never reported (the box answered something that is not a page: gone, refused) is said not to have loaded; what the card sits in (the message, the report) is complete without it.
//
// Chat scroll: nothing here scrolls. The card only changes its own height; the transcript's follow state (`Transcript.tsx` `stickToTail`, on Virtuoso's `totalListHeightChanged`) keeps a transcript that was at the
// bottom at the bottom. A card that scrolls out of the virtualised list and back keeps its fold and its last height (`inlineHtmlStore`).

import { useEffect, useState } from "react";
import { AppWindow, Maximize2 } from "lucide-react";
import { boxStyle, type EmbedDims } from "../inlineEmbed";
import { DelayedLoader } from "./DelayedLoader";
import { openInlineHtml, rememberHeight, rememberShowAll, rememberedHeight, rememberedShowAll } from "./inlineHtmlStore";
import { PageFrame } from "./PageFrame";

/** How tall a card is before Show all: about 300 px in a chat, a little more in a report (its page is the point of the card). */
export const CAP = { chat: 300, report: 330 } as const;
/** A frame that loaded and has said nothing this long after is not a page. */
export const SILENT_MS = 3000;

export type InlineVariant = keyof typeof CAP;

/** The height the card's body is drawn at: the content's, held to the cap until Show all. Pure. */
export function bodyHeight(content: number, variant: InlineVariant, showAll: boolean): number {
  return showAll ? content : Math.min(content, CAP[variant]);
}

export function InlineHtml({ src, title, meta, variant, start, without, silentMs = SILENT_MS }: {
  src: string;
  title: string;
  /** A short line next to the title ("numbers as of 09:02"). */
  meta?: string;
  variant: InlineVariant;
  /** The agent's starting size: what the card is until the page has said its height. */
  start?: EmbedDims;
  /** What is complete without it, for the failure line ("message", "report"). */
  without: string;
  /** How long a loaded frame may stay silent before the card says it didn't load (a test shortens it). */
  silentMs?: number;
}) {
  const [height, setHeight] = useState<number | null>(() => rememberedHeight(src));
  const [showAll, setShowAll] = useState(() => rememberedShowAll(src));
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  // another page is another card
  useEffect(() => {
    setHeight(rememberedHeight(src));
    setShowAll(rememberedShowAll(src));
    setLoaded(false);
    setFailed(false);
  }, [src]);
  // loaded, and still silent a moment later: not a page
  useEffect(() => {
    if (!loaded || height !== null) return;
    const t = setTimeout(() => setFailed(true), silentMs);
    return () => clearTimeout(t);
  }, [loaded, height, silentMs]);

  const onHeight = (h: number) => {
    rememberHeight(src, h);
    setHeight(h);
    setFailed(false);
  };
  const setAll = (on: boolean) => {
    rememberShowAll(src, on);
    setShowAll(on);
  };

  const capped = height !== null && height > CAP[variant];
  const folded = capped && !showAll;
  const shown = height === null ? null : bodyHeight(height, variant, showAll);
  const dims = start ?? { width: null, height: null, aspectRatio: null };
  // before the page has said: the agent's starting box; after: the content's own height (clipped to the cap while folded)
  const bodyStyle = shown === null ? boxStyle(dims) : { height: shown };

  return (
    <section className="wm-inl" data-variant={variant} data-state={failed ? "failed" : height === null ? "loading" : "ready"} data-folded={folded ? "" : undefined} aria-label={title}>
      <div className="wm-inl-h">
        <AppWindow size={16} aria-hidden="true" className="wm-inl-ico" />
        <b className="wm-inl-title">{title}</b>
        {meta ? <span className="wm-inl-meta">{meta}</span> : null}
        <span className="wm-inl-sp" />
        <button type="button" className="wm-inl-x" aria-label="Open over the page" title="Open over the page" onClick={() => openInlineHtml({ src, title, meta })}>
          <Maximize2 size={16} aria-hidden="true" />
        </button>
      </div>
      {failed ? (
        <div className="wm-inl-fail" role="alert" style={boxStyle({ width: null, height: 160, aspectRatio: null })}>
          This didn’t load. The {without} is complete without it.
        </div>
      ) : (
        <div className="wm-inl-b" style={bodyStyle} data-testid="wm-inline-body">
          {/* the frame is the content's whole height; the body clips it to the cap */}
          <div className="wm-inl-in" style={{ height: height ?? "100%" }}>
            <PageFrame src={src} title={title} onLoad={() => setLoaded(true)} onHeight={onHeight} lazy />
          </div>
          {height === null && (
            <div className="wm-inl-load">
              <DelayedLoader pending label="Loading" />
            </div>
          )}
          {folded && (
            <div className="wm-inl-more">
              <button type="button" className="wm-btn" onClick={() => setAll(true)}>
                Show all
              </button>
            </div>
          )}
        </div>
      )}
      {capped && showAll && !failed && (
        <div className="wm-inl-less">
          <button type="button" className="wm-btn" onClick={() => setAll(false)}>
            Show less
          </button>
        </div>
      )}
    </section>
  );
}
