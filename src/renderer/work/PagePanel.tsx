// The page panel (HTML artifacts step 1; mockup `page-panel.html`, spec §4.A): a page opens FULLY EXPANDED over the main section (the shared `Sheet`, expanded, and not held to the text measure), and
// the panel's own Collapse can shrink it to the side panel, which is then remembered for the session like any other panel. Under the head, the page bar: the version picker (`v3 ▾`, a popover listing the
// versions; drawn only when there is more than one), and Share link at the right. An older version on screen says so in a band. Then the page in its locked frame (`PageFrame`), and the note
// composer under it (`PageComposer`).
//
// Pinned feedback (step 4) is in the bar and on the page: the Comment toggle (aria-pressed), the Notes button with its count (always there, Comment on or off) and the list it opens (`PageNotes.tsx`), and the note
// popover at a spot; `usePagePins` holds the state and talks to the page's frame. The composer under the page is the Send of the whole bundle.
//
// There is no address field and no "sandboxed" label (the lock is enforced, not labelled).

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Share2 } from "lucide-react";
import type { ArtifactGet, ArtifactRow } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { nowMs } from "../clock";
import { closeArtifactPage, usePageRow } from "./pagePanelStore";
import { PageComposer } from "./PageComposer";
import { PageFrame, type PageFrameHandle } from "./PageFrame";
import { CommentToggle, hasPopover, NoteEditor, NotesButton, popoverOpen } from "./PageNotes";
import { nextNumber } from "./pageNotesView";
import { usePagePins } from "./usePagePins";
import { agoText, pageSubtitle, sharedText, versionLabel } from "./pageView";
import { ReadState } from "./ReadState";
import { DelayedLoader } from "./DelayedLoader";
import { Sheet } from "./Sheet";
import { Pill } from "./StatusPill";
import { useWorkRead } from "./useWorkRead";

/** A native popover (`popover="auto"`: top layer, light dismiss, Esc, focus back to its button) set under its button. Anchor positioning is newer than the desktop's Chromium (126), so the place is worked out when it opens. */
function usePopoverUnder<T extends HTMLElement = HTMLDivElement>() {
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<T>(null);
  const wired = useRef<{ el: T; place: (e: Event) => void } | null>(null);
  // Looked at after every render, not once: the Notes list is drawn only when the page has loaded, so its element may arrive after the first render
  useEffect(() => {
    const el = pop.current;
    if (wired.current?.el === el) return;
    if (wired.current) wired.current.el.removeEventListener("toggle", wired.current.place);
    wired.current = null;
    if (!el) return;
    const place = (e: Event) => {
      if ((e as ToggleEvent).newState !== "open" || !trigger.current) return;
      const t = trigger.current.getBoundingClientRect();
      el.style.top = `${Math.round(t.bottom + 6)}px`;
      el.style.left = `${Math.max(8, Math.min(Math.round(t.left), window.innerWidth - el.offsetWidth - 8))}px`;
    };
    el.addEventListener("toggle", place);
    wired.current = { el, place };
  });
  useEffect(
    () => () => {
      if (wired.current) wired.current.el.removeEventListener("toggle", wired.current.place);
      wired.current = null;
    },
    [],
  );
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

/** The box's address: where a voice note's audio is read from (the page's own address is on the box). */
const originOf = (url: string | null | undefined): string | null => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};

function PageBody({ shownId, onPick, read }: { shownId: string; onPick: (id: string) => void; read: PageRead }) {
  const [loaded, setLoaded] = useState(false);
  const data = read.data;
  const page = data?.page;
  const src = page?.url && data?.availability === "available" ? page.url : null;
  useEffect(() => setLoaded(false), [src]);

  const frameRef = useRef<PageFrameHandle>(null);
  const pins = usePagePins({ page, frameRef, loaded });
  const { trigger: notesTrigger, pop: notesPop } = usePopoverUnder<HTMLDialogElement>();
  const openNotes = useCallback(() => {
    const el = notesPop.current;
    if (el && hasPopover() && !popoverOpen(el)) el.showPopover();
  }, [notesPop]);
  // a new version arrived while the page is open: the list opens by itself, so the person sees what became of the notes (only when there are notes to see)
  const latestId = page?.latestId ?? null;
  const seenLatest = useRef<string | null>(null);
  const hasNotes = pins.groups.yours.length + pins.groups.earlier.length + pins.groups.notPlaced.length > 0;
  useEffect(() => {
    if (latestId === null) return;
    if (seenLatest.current !== null && seenLatest.current !== latestId && hasNotes) openNotes();
    seenLatest.current = latestId;
  }, [latestId, hasNotes, openNotes]);

  const frameSays = (() => {
    if (read.error != null || data == null) return null;
    if (data.availability !== "available") return "The page isn’t there any more.";
    if (!page) return "This isn’t a page.";
    if (!page.url) return "This box has no address to show pages from.";
    return null;
  })();

  const latest = page ? { id: page.latestId, version: page.versions[0]?.version ?? page.version } : null;
  const pinned = page && src && hasPopover();
  const edit = pins.edit;
  const hint = pins.attaching !== null ? `Click where note ${pins.attaching} belongs.` : "Click a dashed spot, or anywhere, to leave a note.";
  return (
    <div className="wm-pagecol">
      <div className="wm-pbar">
        {page && <VersionMenu page={page} shownId={shownId} onPick={onPick} />}
        {pinned && (
          <>
            <CommentToggle on={pins.mode} onToggle={pins.toggle} />
            <NotesButton
              trigger={notesTrigger}
              popRef={notesPop}
              props={{ groups: pins.groups, hasSpots: pins.spots.length > 0, shown: pins.shown, latest: pins.latest, sentLine: pins.sentLine, onJumpNote: pins.jumpToNote, onJumpAsk: pins.jumpToAsk, onAttach: pins.attach }}
            />
          </>
        )}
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
              <PageFrame ref={frameRef} src={src} title={data.row.title} onLoad={() => setLoaded(true)} onPins={pinned ? pins.onFrame : undefined} linksOff={pins.mode} />
              {!loaded && (
                <div className="wm-pload">
                  <DelayedLoader pending label="Opening the page" />
                </div>
              )}
            </>
          )
        )}
      </div>
      {pinned && pins.mode && (
        <p className="wm-phint" role={pins.silent ? "alert" : "status"}>
          {pins.silent ? "This page didn’t answer, so it can’t take pins." : hint}
        </p>
      )}
      {pinned && edit && (
        <NoteEditor
          key={edit.seq}
          edit={edit}
          number={edit.note?.n ?? nextNumber(pins.spots, pins.notes, edit.anchor.id)}
          ask={edit.anchor.id !== undefined ? pins.spots.find((s) => s.id === edit.anchor.id)?.ask : undefined}
          asker={data?.row.agentName || data?.row.agent || "The agent"}
          sessionId={data?.row.sessionId ?? shownId}
          frameRef={frameRef}
          onSave={pins.saveEdit}
          onClose={pins.closeEdit}
        />
      )}
      {page && latest && data && (
        <PageComposer
          row={data.row}
          shown={page.version}
          latest={latest}
          lineage={page.lineage}
          pins={{ drafts: pins.drafts, spots: pins.spots, audioBase: originOf(page.url), onSent: openNotes }}
        />
      )}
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
      {row ? <PageBody key={row.id} shownId={shownId} onPick={setPicked} read={read} /> : null}
    </Sheet>
  );
}
