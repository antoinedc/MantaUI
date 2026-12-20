// The page panel (HTML artifacts step 1; mockup `page-panel.html`, spec §4.A): a page opens FULLY EXPANDED over the main section (the shared `Sheet`, expanded, and not held to the text measure), and
// the panel's own Collapse can shrink it to the side panel, which is then remembered for the session like any other panel. Under the head, the page bar: the version picker (`v3 ▾`, a popover listing the
// versions; drawn only when there is more than one), and Share link at the right. An older version on screen says so in a band. Then the page in its locked frame (`PageFrame`), and the note
// composer under it (`PageComposer`).
//
// There is no address field, no "sandboxed" label (the lock is enforced, not labelled), no Comment mode and no pins (a later step).

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Share2 } from "lucide-react";
import type { ArtifactGet, ArtifactRow } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { nowMs } from "../clock";
import { closeArtifactPage, usePageRow } from "./pagePanelStore";
import { PageComposer } from "./PageComposer";
import { PageFrame } from "./PageFrame";
import { agoText, pageSubtitle, sharedText, versionLabel } from "./pageView";
import { ReadState } from "./ReadState";
import { DelayedLoader } from "./DelayedLoader";
import { Sheet } from "./Sheet";
import { Pill } from "./StatusPill";
import { useWorkRead } from "./useWorkRead";

const hasPopover = (): boolean => typeof HTMLElement !== "undefined" && Object.prototype.hasOwnProperty.call(HTMLElement.prototype, "popover");

/** Is this popover showing? (A browser without popovers doesn't know the selector: nothing is open.) */
const popoverOpen = (el: HTMLElement | null): boolean => {
  try {
    return el?.matches(":popover-open") ?? false;
  } catch {
    return false;
  }
};

/** A native popover (`popover="auto"`: top layer, light dismiss, Esc, focus back to its button) set under its button. Anchor positioning is newer than the desktop's Chromium (126), so the place is worked out when it opens. */
function usePopoverUnder() {
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = pop.current;
    if (!el) return;
    const place = (e: Event) => {
      if ((e as ToggleEvent).newState !== "open" || !trigger.current) return;
      const t = trigger.current.getBoundingClientRect();
      el.style.top = `${Math.round(t.bottom + 6)}px`;
      el.style.left = `${Math.max(8, Math.min(Math.round(t.left), window.innerWidth - el.offsetWidth - 8))}px`;
    };
    el.addEventListener("toggle", place);
    return () => el.removeEventListener("toggle", place);
  }, []);
  return { trigger, pop };
}

type Shared = { state: "idle" } | { state: "creating" } | { state: "done"; url: string; expiresAt: number | null; copied: boolean; version: number } | { state: "failed"; message: string };

function VersionMenu({ page, shownId, onPick }: { page: NonNullable<ArtifactGet["page"]>; shownId: string; onPick: (id: string) => void }) {
  const id = useId();
  const { trigger, pop } = usePopoverUnder();
  const now = nowMs();
  if (page.versions.length < 2) return <span className="wm-pver">{versionLabel(page.version)}</span>;
  return (
    <>
      <button ref={trigger} type="button" className="wm-btn wm-pver-btn" aria-label={`Version ${versionLabel(page.version)}: choose another`} {...({ popovertarget: id } as object)}>
        {versionLabel(page.version)}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div id={id} ref={pop} className="wm-pmenu" aria-label="Versions of this page" {...({ popover: "auto" } as object)}>
        {page.versions.map((v) => (
          <button
            key={v.id}
            type="button"
            className="wm-pmi"
            aria-current={v.id === shownId ? "true" : undefined}
            onClick={() => {
              pop.current?.hidePopover();
              onPick(v.id);
            }}
          >
            <span>
              {versionLabel(v.version)}
              {v.id === page.latestId ? " · latest" : ""}
            </span>
            <small>{agoText(v.createdAt, now)}</small>
          </button>
        ))}
      </div>
    </>
  );
}

function ShareLink({ rowId, version }: { rowId: string; version: number }) {
  const id = useId();
  const { trigger, pop } = usePopoverUnder();
  const [shared, setShared] = useState<Shared>({ state: "idle" });
  // another version, or another page, is another link: the last one's outcome goes
  useEffect(() => setShared({ state: "idle" }), [rowId]);

  const start = async () => {
    // a press that closes the open popover (the browser toggles it after this) makes no link
    if (popoverOpen(pop.current)) return;
    setShared({ state: "creating" });
    try {
      const out = await window.api.artifactsSharePage({ id: rowId });
      let copied = false;
      try {
        await navigator.clipboard.writeText(out.url);
        copied = true;
      } catch {
        // said in the outcome line: the link is shown to select
      }
      setShared({ state: "done", url: out.url, expiresAt: out.expiresAt, copied, version });
    } catch (e) {
      setShared({ state: "failed", message: errText(e) });
    }
  };

  return (
    <>
      <button ref={trigger} type="button" className="wm-btn" onClick={() => void start()} aria-busy={shared.state === "creating" || undefined} {...({ popovertarget: id } as object)}>
        <Share2 size={14} aria-hidden="true" />
        Share link
      </button>
      <div id={id} ref={pop} className="wm-pmenu wm-pshare" role="status" aria-label="Share link" {...({ popover: "auto" } as object)}>
        {shared.state === "creating" && <p>Creating the link…</p>}
        {shared.state === "done" && (
          <>
            <p>{sharedText(shared.version, shared.expiresAt, shared.copied)}</p>
            <input className="wm-purl" readOnly value={shared.url} aria-label="Public link" onFocus={(e) => e.currentTarget.select()} />
          </>
        )}
        {shared.state === "failed" && (
          <p className="wm-err" role="alert">
            Couldn’t make a public link. {shared.message}
          </p>
        )}
      </div>
    </>
  );
}

type PageRead = ReturnType<typeof useWorkRead<ArtifactGet>>;

function PageBody({ row, shownId, onPick, read }: { row: ArtifactRow; shownId: string; onPick: (id: string) => void; read: PageRead }) {
  const [loaded, setLoaded] = useState(false);
  const data = read.data;
  const page = data?.page;
  const src = page?.url && data?.availability === "available" ? page.url : null;
  useEffect(() => setLoaded(false), [src]);

  const frameSays = (() => {
    if (read.error != null || data == null) return null;
    if (data.availability !== "available") return "The page isn’t there any more.";
    if (!page) return "This isn’t a page.";
    if (!page.url) return "This box has no address to show pages from.";
    return null;
  })();

  const latest = page ? { id: page.latestId, version: page.versions[0]?.version ?? page.version } : null;
  return (
    <div className="wm-page">
      <div className="wm-pbar">
        {page && <VersionMenu page={page} shownId={shownId} onPick={onPick} />}
        <span className="wm-pspace" />
        {page && hasPopover() && <ShareLink rowId={shownId} version={page.version} />}
      </div>
      {page && latest && page.version !== latest.version && (
        <p className="wm-pold" role="status">
          You’re looking at {versionLabel(page.version)}. Feedback goes to the latest version, {versionLabel(latest.version)}.
        </p>
      )}
      <div className="wm-pview">
        {read.error != null ? (
          <ReadState loading={false} error={read.error} subject="this page" onRetry={() => void read.reload()} />
        ) : data == null ? (
          <ReadState loading={read.loading} error={null} subject="this page" onRetry={() => void read.reload()} />
        ) : frameSays ? (
          <p className="wm-pnote" role="status">
            {frameSays}
          </p>
        ) : (
          src && (
            <>
              <PageFrame src={src} title={data.row.title} onLoad={() => setLoaded(true)} />
              {!loaded && (
                <div className="wm-pload">
                  <DelayedLoader pending label="Opening the page" />
                </div>
              )}
            </>
          )
        )}
      </div>
      {page && latest && data && <PageComposer row={data.row} shown={page.version} latest={latest} />}
    </div>
  );
}

/** The page panel. App mounts it once. */
export function PagePanel() {
  const opened = usePageRow();
  const last = useRef<ArtifactRow | null>(null);
  if (opened) last.current = opened;
  const row = opened ?? last.current;
  // the version on screen: the one that was opened, until the person picks another from the menu (another page starts at its own)
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => setPicked(null), [opened?.id]);
  const shownId = picked ?? row?.id ?? "";
  const read = useWorkRead(opened ? () => window.api.artifactsGet({ id: shownId }) : null, shownId, { project: row?.project, artifacts: true });
  const page = read.data?.page;
  // the heading and subtitle stay while the panel slides out (its body does the same inside Sheet)
  const sub = useRef("");
  if (opened && row) sub.current = page ? pageSubtitle(page, read.data?.row ?? row, nowMs()) : [row.agentName || row.agent, row.number != null ? `task #${row.number}` : ""].filter(Boolean).join(" · ");
  return (
    <Sheet open={opened != null} onClose={closeArtifactPage} title={row?.title ?? ""} header={<Pill tone="idle" label="Page" />} subtitle={sub.current || undefined} testId="wm-artifact-page" wide>
      {row ? <PageBody key={row.id} row={row} shownId={shownId} onPick={setPicked} read={read} /> : null}
    </Sheet>
  );
}
