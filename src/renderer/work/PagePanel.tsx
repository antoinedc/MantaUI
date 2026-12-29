// The page panel (HTML artifacts step 1; mockup `page-panel.html`, spec §4.A): a page opens FULLY EXPANDED over the main section (the shared `Sheet`, expanded, and not held to the text measure), the app's
// sidebar hidden for the room, and the panel's own Collapse can shrink it to the side panel, which is then remembered for the session like any other panel. The head is ONE row: the title, the version (`v3 ▾`,
// a popover listing the versions when there is more than one), the page's controls, Expand / Collapse and ×. Under it one band says that an older version is on screen and what changed in the one on screen
// (each version's text is in the menu too; plain text). Then the page in its locked frame (`PageFrame`), with
// the note composer (`PageComposer`) floating over its foot; the frame is asked to leave that much room at its end (`usePageEndSpace`).
//
// Pinned feedback (step 4) is in the head and on the page: the one Notes button (Add a note, Notes with its number, Done while adding) and the list it opens (`PageNotes.tsx`), and the note popover at a spot;
// `usePagePins` holds the state and talks to the page's frame. Esc goes back one step, from here or from inside the page. The floating composer is the Send of the whole bundle.
//
// There is no address field and no "sandboxed" label (the lock is enforced, not labelled).

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Share2 } from "lucide-react";
import type { ArtifactGet, ArtifactRow } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { nowMs } from "../clock";
import { useNarrow } from "../shell/WmNarrow";
import { closeArtifactPage, setPageHold, usePageRow } from "./pagePanelStore";
import { PageComposer } from "./PageComposer";
import { HistoryButtons, PageToolsHead } from "./PageToolsHead";
import { clearSendError, endSend, getSend, subscribeDrafts } from "./pageDraftStore";
import { pageToolsOn, type ToolMessage } from "./pageTools";
import { sendPageNotes } from "./sendPageNotes";
import { getPageNotes } from "./pageNotesStore";
import { usePageCheck } from "./usePageCheck";
import { usePageTools } from "./usePageTools";
import { PageFrame, type PageFrameHandle } from "./PageFrame";
import type { FrameMessage } from "./pagePins";
import { hasPopover, NoteEditor, NotesButton, popoverOpen } from "./PageNotes";
import { nextNumber } from "./pageNotesView";
import { usePagePins, usePageVoice } from "./usePagePins";
import { agoText, sharedText, versionLabel } from "./pageView";
import { ReadState } from "./ReadState";
import { DelayedLoader } from "./DelayedLoader";
import { Sheet } from "./Sheet";
import { useInCall } from "../voiceCall/call";
import { usePageEndSpace } from "./usePageEndSpace";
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
  // when the version on screen was made: said here (the tooltip, and the menu's lines) and nowhere else
  const onScreen = page.versions.find((v) => v.id === shownId) ?? page.versions.find((v) => v.version === page.version);
  const made = onScreen ? `Made ${agoText(onScreen.createdAt, now)}` : undefined;
  if (page.versions.length < 2) return <span className="wm-pver" title={made}>{versionLabel(page.version)}</span>;
  return (
    <>
      <button ref={trigger} type="button" className="wm-btn wm-pver-btn" title={made} aria-label={`Version ${versionLabel(page.version)}: choose another`} {...({ popovertarget: id } as object)}>
        {versionLabel(page.version)}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div id={id} ref={pop} className="wm-pmenu wm-pvers" aria-label="Versions of this page" {...({ popover: "auto" } as object)}>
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
            <span className="wm-pmi-line">
              <span>
                {versionLabel(v.version)}
                {v.id === page.latestId ? " · latest" : ""}
              </span>
              <small>{agoText(v.createdAt, now)}</small>
            </span>
            {v.changes && <span className="wm-pmi-changes">{v.changes}</span>}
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
      <button ref={trigger} type="button" className="wm-btn" title="Share link" onClick={() => void start()} aria-busy={shared.state === "creating" || undefined} {...({ popovertarget: id } as object)}>
        <Share2 size={14} aria-hidden="true" />
        <span className="wm-blabel">Share link</span>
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

function PageBody({ shownId, onPick, read, bar }: { shownId: string; onPick: (id: string) => void; read: PageRead; /** the slot in the panel's head for the page's controls */ bar: HTMLElement | null }) {
  const [loaded, setLoaded] = useState(false);
  // which document `loaded` is about: in the render where the address has just changed, `loaded` still speaks of the last one
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const data = read.data;
  const page = data?.page;
  const src = page?.url && data?.availability === "available" ? page.url : null;
  useEffect(() => {
    setLoaded(false);
    setLoadedSrc(null);
  }, [src]);

  const inCall = useInCall();
  const frameRef = useRef<PageFrameHandle>(null);
  const [float, setFloat] = useState<HTMLDivElement | null>(null);
  const room = usePageEndSpace({ frameRef, float, loaded, src });
  // the composer covers none of the frame when the panel had to keep the frame above it
  const boards = usePageTools({ frameRef, loaded, src, page, shownId: data?.row.id ?? shownId, foot: room.noRoom ? 0 : room.height });
  const { mockup } = boards;
  const pins = usePagePins({ page, frameRef, loaded, shownId: data?.row.id ?? shownId, tools: boards });
  const check = usePageCheck({ page, src, shownId: data?.row.id ?? shownId, loaded, title: data?.row.title ?? "" });
  const agent = data?.row.agent ? `@${data.row.agent}` : "The agent";
  // Undo, Redo, Full size and Send leave the keys in the mockup, so that Esc keeps its step-by-step order there. Pressed by keyboard, the button keeps the focus and the next Esc goes back into the mockup first.
  const keysOwed = useRef(false);
  const toMockup = (act: () => void, byPointer: boolean) => {
    act();
    keysOwed.current = !byPointer;
    if (byPointer) frameRef.current?.focus();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || !keysOwed.current) return;
      const target = e.target as HTMLElement;
      // the button, or nowhere (it was disabled by its own press)
      if (target !== document.body && !target.closest?.("[data-keys]")) return;
      if ([...(colRef.current?.closest("dialog")?.querySelectorAll<HTMLElement>(".wm-pmenu, .wm-pnote-pop") ?? [])].some(popoverOpen)) return;
      e.preventDefault();
      keysOwed.current = false;
      frameRef.current?.focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
  const { trigger: notesTrigger, pop: notesPop } = usePopoverUnder<HTMLDialogElement>();
  const focusAdd = useRef(false);
  const showList = useCallback(() => {
    const el = notesPop.current;
    if (el && hasPopover() && !popoverOpen(el)) el.showPopover();
  }, [notesPop]);
  // on a mockup with a tool on the keys belong to the page: Esc goes on stepping out there
  const keysInPage = mockup && boards.tool !== "use";
  const closeList = (fromPage?: boolean) => {
    notesPop.current?.hidePopover();
    if (!(fromPage && keysInPage)) notesTrigger.current?.focus();
  };
  const { adding, stopAdding, listOpen, edit, back, wentBack } = pins;
  // the list opening by itself (after Send) ends adding: the two are never both on. Never over an open note: that would close it and lose the words not yet added
  // (a ref, because a Send that finishes calls the function it was started with)
  const noteOpen = useRef(false);
  noteOpen.current = edit !== null;
  const openNotes = useCallback(() => {
    if (noteOpen.current) return;
    stopAdding();
    showList();
  }, [stopAdding, showList]);
  usePageVoice(pins, { row: data?.row, page, ready: Boolean(page && src && hasPopover()), audioBase: originOf(page?.url), onSent: openNotes, mockup, settle: boards.settle, onScreen: { id: data?.row.id ?? shownId, loaded: loaded && loadedSrc === src }, press: boards.press });
  // the head's Send, on a mockup (it has no message box): every unsent change, one message
  const sending = useSyncExternalStore(subscribeDrafts, () => getSend(page?.lineage ?? ""));
  const sendChanges = async () => {
    if (!page || !data) return;
    const newest = { id: page.latestId, version: page.versions[0]?.version ?? page.version };
    const lineage = page.lineage;
    clearSendError(lineage);
    await boards.settle?.();
    let target;
    try {
      target = await window.api.artifactsFeedbackTarget({ id: newest.id });
    } catch (e) {
      endSend(lineage, `Couldn't send — ${errText(e)}`);
      return;
    }
    const out = await sendPageNotes({ row: data.row, shown: page.version, latest: newest, lineage, target, spots: pins.spots, audioBase: originOf(page.url), mockup: true }, getPageNotes(lineage).filter((n) => !n.sent && !n.refused), "");
    if (out?.ok) openNotes();
  };
  // closing and switching version wait for what is being typed
  const settleRef = useRef(boards.settle);
  settleRef.current = boards.settle;
  useEffect(() => {
    setPageHold(() => {
      const wait = settleRef.current?.();
      return (
        wait?.then((kept) => {
          // (Esc and × have already closed the dialog: it comes back to say why the words were not kept)
          const panel = colRef.current?.closest("dialog");
          if (!kept && panel && !panel.open) panel.showModal();
          return kept;
        }) ?? null
      );
    });
    return () => setPageHold(null);
  }, []);
  const pickVersion = (id: string) => {
    const wait = boards.settle?.();
    if (!wait) return onPick(id);
    void wait.then((kept) => kept && onPick(id));
  };
  // a note the person closed: back to the list it came from, else to the bar's button
  useEffect(() => {
    if (!back) return;
    if (back.to === "list") {
      focusAdd.current = true;
      showList();
    } else if (keysInPage) frameRef.current?.focus();
    else notesTrigger.current?.focus();
    wentBack();
  }, [back, wentBack, showList, notesTrigger, keysInPage]);

  // Esc goes back one step: the note, then adding or the list; with none of them it is the panel's own (it closes)
  const goBack = (fromPage?: boolean) => {
    if (edit) pins.closeEdit();
    else if (adding) {
      stopAdding();
      notesTrigger.current?.focus();
    } else if (listOpen) closeList(fromPage);
    // nothing left to step out of in the mockup: its full size is next
    else if (fromPage && boards.canvas?.full) boards.toggleFull();
  };
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  const colRef = useRef<HTMLDivElement>(null);
  const notesUi = adding || listOpen || edit !== null;
  useEffect(() => {
    if (!notesUi) return;
    const onKey = (e: KeyboardEvent) => {
      // (the composer's own Esc, e.g. a recording's, is its own)
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      const panel = colRef.current?.closest("dialog");
      if (!panel || (e.target !== document.body && !panel.contains(e.target as Node))) return;
      // the version menu and the share popover close first, by themselves
      if ([...panel.querySelectorAll<HTMLElement>(".wm-pvers, .wm-pshare")].some(popoverOpen)) return;
      // (this also keeps the browser from closing the panel, or the popover, by itself)
      e.preventDefault();
      goBackRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [notesUi]);
  const fromFrame = (m: FrameMessage) => (m.kind === "esc" ? goBackRef.current(true) : pins.onFrame(m));
  const fromTools = (m: ToolMessage) => (m.kind === "note" ? pins.onComment(m) : boards.onTool(m));
  const refused = pins.notes.filter((n) => n.refused);

  // why a link pressed in this page didn't open
  const [linkSaid, setLinkSaid] = useState<{ src: string; message: string } | null>(null);

  const frameSays = (() => {
    if (read.error != null || data == null) return null;
    if (data.availability !== "available") return "The page isn’t there any more.";
    if (!page) return "This isn’t a page.";
    if (!page.url) return "This box has no address to show pages from.";
    return null;
  })();

  const latest = page ? { id: page.latestId, version: page.versions[0]?.version ?? page.version } : null;
  const pinned = page && src && hasPopover();
  const hint = pins.attaching !== null ? `Click where note ${pins.attaching} belongs.` : "Click a dashed spot, or anywhere, to leave a note.";
  return (
    <div className="wm-pagecol" ref={colRef}>
      {bar &&
        createPortal(
          <div className="wm-pbar">
            {page && <VersionMenu page={page} shownId={shownId} onPick={pickVersion} />}
            {pinned && mockup && <HistoryButtons canUndo={boards.canUndo} canRedo={boards.canRedo} onUndo={(byPointer) => toMockup(boards.undo, byPointer)} onRedo={(byPointer) => toMockup(boards.redo, byPointer)} />}
            {pinned && (
              <NotesButton
                mode={mockup ? "changes" : pageToolsOn() && !boards.oldBox ? "list" : "today"}
                sending={sending.pending}
                trigger={notesTrigger}
                popRef={notesPop}
                adding={adding}
                listOpen={listOpen}
                focusAdd={focusAdd}
                onListOpen={pins.setListOpen}
                onAdd={pins.startAdding}
                onDone={stopAdding}
                props={{ groups: pins.groups, hasSpots: pins.spots.length > 0, shown: pins.shown, latest: pins.latest, sentLine: pins.sentLine, onJumpNote: pins.jumpToNote, onJumpAsk: pins.jumpToAsk, onAttach: pins.attach, onRemove: pins.remove, verdicts: pins.verdicts, checkFailure: check.failure, asker: agent }}
              />
            )}
            {pinned && mockup && pins.drafts.length > 0 && (
              <button type="button" className="wm-btn wm-btn-p" disabled={sending.pending} data-keys="" onClick={(e) => toMockup(() => void sendChanges(), e.detail > 0)}>
                Send
              </button>
            )}
            <PageToolsHead canvas={boards.canvas} onFull={(byPointer) => (mockup ? toMockup(boards.toggleFull, byPointer) : boards.toggleFull())} />
            {page && hasPopover() && <ShareLink rowId={shownId} version={page.version} />}
          </div>,
          bar,
        )}
      {page && latest && (page.version !== latest.version || page.changes) && (
        <p className="wm-pold" role="status">
          {page.version !== latest.version && (
            <span>
              You’re looking at {versionLabel(page.version)}. Feedback goes to the latest version, {versionLabel(latest.version)}.
            </span>
          )}
          {page.changes && (
            <span>
              Changed since {versionLabel(page.version - 1)}: {page.changes}
            </span>
          )}
        </p>
      )}
      <div className="wm-pview" data-noroom={room.noRoom || undefined} style={room.noRoom ? ({ "--wm-pfloat-h": `${room.height}px` } as CSSProperties) : undefined}>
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
              <PageFrame ref={frameRef} src={src} title={data.row.title} onLoad={() => {
                setLoaded(true);
                setLoadedSrc(src);
              }} onPins={pinned ? fromFrame : undefined} onEndSpace={room.onApplied} onCanvas={boards.onCanvas} onTool={pinned ? fromTools : undefined} onLinkSaid={(message) => setLinkSaid(message === null ? null : { src, message })} linksOff={adding || boards.tool !== "use"} />
              {check.frame}
              {!loaded && (
                <div className="wm-pload">
                  <DelayedLoader pending label="Opening the page" />
                </div>
              )}
            </>
          )
        )}
        {page && latest && data && (
          // the composer floats over the foot of the page; only the card takes the pointer
          <div className="wm-pfloat" ref={setFloat}>
            {pinned && (
              // (always there, so that a screen reader hears the hint when adding starts)
              <div className="wm-plive" role="status">
                {pins.silent && (adding || listOpen) ? (
                  <p className="wm-phint" role="alert">
                    This page didn’t answer, so it can’t take pins.
                  </p>
                ) : adding ? (
                  <p className="wm-phint">{hint}</p>
                ) : null}
              </div>
            )}
            {boards.save.loadFailed && (
              <p className="wm-phint" role="alert">
                Couldn’t load your saved notes. Trying again.
              </p>
            )}
            {boards.save.saveFailed && (
              <p className="wm-phint" role="alert">
                Not saved on the box yet. Trying again.
              </p>
            )}
            {refused.length > 0 && (
              <p className="wm-phint" role="alert">
                Note {refused.map((n) => n.n).join(", ")} wasn’t saved and won’t be sent. {refused[0].refused}
              </p>
            )}
            {boards.refusal && (
              <p className="wm-phint" role="alert">
                {boards.refusal}
              </p>
            )}
            {mockup && boards.fault && (
              <p className="wm-phint" role="status">
                This mockup redraws itself, so your changes are kept but can’t be shown.
              </p>
            )}
            {mockup && sending.error && (
              <p className="wm-phint" role="alert">
                {sending.error}
              </p>
            )}
            {boards.unanswered && (
              <p className="wm-phint" role="alert">
                The page didn’t answer, so full size didn’t change.
              </p>
            )}
            {linkSaid?.src === src && (
              <p className="wm-phint" role="alert">
                {linkSaid.message}
              </p>
            )}
            {!mockup && <div className="wm-pcard" hidden={inCall}>
              <div className="wm-pblur" aria-hidden="true" />
              <PageComposer
                row={data.row}
                shown={page.version}
                latest={latest}
                lineage={page.lineage}
                pins={{ drafts: pins.drafts, spots: pins.spots, audioBase: originOf(page.url), onSent: openNotes }}
              />
            </div>}
          </div>
        )}
      </div>
      {pinned && edit && (
        <NoteEditor
          key={edit.seq}
          edit={edit}
          number={edit.note?.n ?? nextNumber(pins.spots, pins.notes, edit.anchor?.id, pins.retired)}
          ask={edit.anchor?.id !== undefined ? pins.spots.find((s) => s.id === edit.anchor?.id)?.ask : undefined}
          asker={data?.row.agentName || data?.row.agent || "The agent"}
          sessionId={data?.row.sessionId ?? shownId}
          frameRef={frameRef}
          unsaved={pins.unsaved}
          onSave={pins.saveEdit}
          onClose={pins.closeEdit}
          onDismiss={pins.dismissEdit}
          onRemove={edit.comment ? pins.removeComment : pins.remove}
          comment={edit.comment}
          keepRef={pins.keepOpen}
          verdict={edit.note ? pins.verdicts.get(edit.note.n) : undefined}
          checkFailure={check.failure}
          by={agent}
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
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const title = row?.title ?? "";
  const narrow = useNarrow();
  return (
    <Sheet open={opened != null} onClose={closeArtifactPage} title={<span title={title}>{title}</span>} testId="wm-artifact-page" wide toolbar={setBar} tucksSidebar={!narrow}>
      {row ? <PageBody key={row.id} shownId={shownId} onPick={setPicked} read={read} bar={bar} /> : null}
    </Sheet>
  );
}
