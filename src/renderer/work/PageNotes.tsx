// The parts of pinned feedback the person sees (HTML artifacts step 4; mockup `feedback.html`, spec §4.D; one button: docs/screens/page-notes/proposal.html): the bar's one Notes button, its list (a popover under the button, so the page keeps its full
// width), and the note being written at a spot (a `<dialog popover>`: top layer, light dismiss, Esc; the page stays interactive and is not made inert: guide `dialog` Rule 2).
//
// Every spot and every marker is a button in the page's tab order (the frame draws them); a free pin needs a pointer, the note under the page covers the keyboard. The state lives in `usePagePins`.

import { Check, MessageSquare, MessageSquarePlus, Mic } from "lucide-react";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { formatClock } from "../../shared/waveform.mjs";
import { MicButton, RecordingRow } from "../ComposerParts";
import { useLiteVoice } from "../hooks/useLiteVoice";
import type { PageFrameHandle } from "./PageFrame";
import type { NoteVoice, PageNote } from "./pageNotesStore";
import { changeWords, countsLine, noteState, screenWords, type Groups, type Spot, type Verdict } from "./pageNotesView";
import type { Edit } from "./usePagePins";

export const hasPopover = (): boolean => typeof HTMLElement !== "undefined" && Object.prototype.hasOwnProperty.call(HTMLElement.prototype, "popover");

/** Is this popover showing? (A browser without popovers doesn't know the selector: nothing is open.) */
export const popoverOpen = (el: HTMLElement | null): boolean => {
  try {
    return el?.matches(":popover-open") ?? false;
  } catch {
    return false;
  }
};

const NOTE_W = 300;

/** "Marked spot · headline", "Free pin · near “Skip for now”" or "Whole page". */
export const spotTitle = (anchor: { id?: string; text: string } | null): string => (!anchor ? "Whole page" : anchor.id !== undefined ? `Marked spot · ${anchor.id}` : anchor.text ? `Free pin · near “${anchor.text.length > 36 ? `${anchor.text.slice(0, 36)}…` : anchor.text}”` : "Free pin");

/** A note's row in the list: its spot, and the screen it was made on. */
const rowTitle = (note: PageNote): string => `${note.target?.name ? `${note.target.name}${note.target.board ? ` · board ${note.target.board}` : ""}` : spotTitle(note.anchor)}${note.screenNames ? ` · on ${screenWords(note.screenNames)}` : ""}`;

export const CHECK_FAILED = { unanswered: "Not checked yet: the page didn’t answer.", unsaved: "Not checked yet: the answer couldn’t be saved." } as const;

/** Only `built` looks resolved; open and not placed take the warning colour. */
const verdictTone = (v: Verdict) => (v.tone === "built" ? "resolved" : v.tone === "open" || v.tone === "gone" ? "unplaced" : "sent");

/** What became of a sent change, and the agent's answer under it. */
function Outcome({ verdict, asker }: { verdict: Verdict; asker: string }) {
  return (
    <>
      {verdict.lines.length > 0 && (
        <span className="wm-pn-o" data-tone={verdict.tone}>
          {verdict.lines.join(" ")}
        </span>
      )}
      {verdict.answer && (
        <span className="wm-pn-o">
          {asker}: {verdict.answer}
        </span>
      )}
    </>
  );
}

/** The number on a marker, in its state's colour: hollow for a spot that waits, a check once resolved. A screen reader hears "Note 3" or "Spot 2", not a bare digit. */
function Badge({ n, tone }: { n: number; tone: "ask" | "draft" | "sent" | "resolved" | "unplaced" }) {
  return (
    <span className="wm-pn-n" data-tone={tone}>
      <span className="sr-only">
        {tone === "ask" ? "Spot" : "Note"} {n}.{" "}
      </span>
      <span aria-hidden="true">{tone === "resolved" ? <Check size={12} strokeWidth={3} /> : n}</span>
    </span>
  );
}

function VoiceChip({ voices }: { voices: NoteVoice[] }) {
  if (!voices.length) return null;
  return (
    <span className="wm-pn-vc">
      <Mic size={12} aria-hidden="true" />
      Voice note · {formatClock(voices.reduce((t, v) => t + v.durationMs, 0))}
    </span>
  );
}

// ---- the Notes button and its list ---------------------------------------------------------------------------------------------------------------------------------
export type NotesListProps = {
  groups: Groups;
  /** The agent marked spots on this page (so "Asked for feedback" has a place, even when every spot has its note). */
  hasSpots: boolean;
  shown: number;
  latest: number;
  sentLine: { text: string; version: number } | null;
  onJumpNote: (n: number) => void;
  onJumpAsk: (id: string) => void;
  onAttach: (n: number) => void;
  onRemove: (n: number) => void;
  /** By note number: what became of each sent change on a newer version. */
  verdicts?: ReadonlyMap<number, Verdict>;
  checkFailure?: keyof typeof CHECK_FAILED | null;
  /** Who answered: "@dev". */
  asker?: string;
};

/** Remove a note from this view. A sent one says that the agent keeps it. */
function RemoveNote({ note, onRemove }: { note: PageNote; onRemove: () => void }) {
  return (
    <button type="button" className="wm-pn-link wm-pn-rm" aria-label={`Remove note ${note.n}`} title={note.sent ? "Removes it from this view only: the agent already has it" : "Remove this note"} onClick={onRemove}>
      Remove
    </button>
  );
}

type ButtonProps = {
  props: NotesListProps;
  trigger: RefObject<HTMLButtonElement>;
  popRef: RefObject<HTMLDialogElement>;
  adding: boolean;
  listOpen: boolean;
  /** Set when the person (not the panel by itself) opens the list: focus then goes to "Add a note". */
  focusAdd: MutableRefObject<boolean>;
  onListOpen: (open: boolean) => void;
  onAdd: () => void;
  onDone: () => void;
  /** "today": the Add a note button. With the toolbar (which adds): "list" on a page, "changes" on a mockup, both there only when there is something to list. */
  mode?: "today" | "list" | "changes";
  sending?: boolean;
};

/**
 * The bar's one button, whose words say what pressing it does: "Add a note" (nothing to read: the crosshair at once), "Notes 3" (your notes), "Notes" with a hollow number (only the agent's questions wait) or
 * without one (only earlier or unplaced notes), and "Done" while adding. With something to read it opens the list under it: the page's own popover, with "Add a note" first, your notes in order, "Asked for feedback"
 * (marked spots nobody has written on), "Not placed" (a note whose spot is not in this version) and "Earlier notes" (answered by a newer version; can be hidden). `popRef` lets the panel open it by itself after
 * Send.
 */
export function NotesButton({ props, trigger, popRef, adding, listOpen, focusAdd, onListOpen, onAdd, onDone, mode = "today", sending = false }: ButtonProps) {
  const id = useId();
  const { groups, shown, latest, sentLine, onJumpNote, onJumpAsk, onAttach, onRemove, verdicts, checkFailure = null, asker = "The agent" } = props;
  const counts = verdicts ? countsLine(verdicts) : null;
  const pending = [...(verdicts?.values() ?? [])].some((v) => v.due);
  // "v4 · N answers": on the latest version, once every change has one
  const answered = counts && shown === latest ? `v${latest} · ${verdicts!.size} answer${verdicts!.size === 1 ? "" : "s"}` : null;
  const closeRef = useRef<HTMLButtonElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const onToggle = (e: Event) => {
      const open = (e as ToggleEvent).newState === "open";
      if (open && focusAdd.current) addRef.current?.focus();
      focusAdd.current = false;
      onListOpen(open);
    };
    el.addEventListener("toggle", onToggle);
    return () => {
      el.removeEventListener("toggle", onToggle);
      onListOpen(false);
    };
  }, [popRef, focusAdd, onListOpen]);
  // the pressed button goes with its row: focus stays in the list
  const removeRow = (n: number) => {
    onRemove(n);
    closeRef.current?.focus();
  };
  const [hideEarlier, setHideEarlier] = useState(false);
  const count = groups.yours.length;
  const asked = groups.asks.length;
  const madeOn = groups.madeOn ?? [];
  const older = groups.earlier.length + groups.notPlaced.length + madeOn.length;
  const toSend = [...groups.yours, ...madeOn].filter((n) => !n.sent).length;
  const close = () => popRef.current?.hidePopover();
  // the list closes and the crosshair is on, with focus on the button (now "Done")
  const addFromList = () => {
    close();
    onAdd();
    trigger.current?.focus();
  };
  const some = count > 0 || asked > 0 || older > 0;
  const kind = mode !== "today" ? "list" : adding ? "done" : some ? "list" : "add";
  const changes = `${toSend} change${toSend === 1 ? "" : "s"}`;
  const said = count > 0 ? `Notes, ${count} note${count === 1 ? "" : "s"}` : asked > 0 ? `Notes, ${asked} question${asked === 1 ? "" : "s"} from the agent` : "Notes";
  const Icon = kind === "done" ? Check : kind === "add" ? MessageSquarePlus : MessageSquare;

  const attachFromList = (n: number) => {
    close();
    onAttach(n);
    trigger.current?.focus();
  };

  const item = (note: PageNote, state: "draft" | "sent" | "resolved", sub: string) => {
    const verdict = verdicts?.get(note.n);
    const tone = verdict ? verdictTone(verdict) : state;
    return (
    <li key={note.n} className="wm-pn-row">
      <button type="button" className="wm-pn-i" onClick={() => onJumpNote(note.n)}>
        <Badge n={note.n} tone={tone} />
        <span className="wm-pn-b">
          <span className="wm-pn-w">{sub}</span>
          {changeWords(note) && <span className="wm-pn-tx">{changeWords(note)}</span>}
          {note.text.trim() && <span className="wm-pn-tx">{note.text.trim()}</span>}
          <VoiceChip voices={note.voices} />
          {note.refused && <span className="wm-pn-w wm-err">Not saved, so it won’t be sent. {note.refused}</span>}
          {verdict && <Outcome verdict={verdict} asker={asker} />}
        </span>
      </button>
      <RemoveNote note={note} onRemove={() => removeRow(note.n)} />
      {!note.anchor && !note.sent && (
        <button type="button" className="wm-pn-link wm-pn-at" onClick={() => attachFromList(note.n)}>
          Attach to a spot
        </button>
      )}
    </li>
    );
  };

  const asksSection = props.hasSpots && (
    <>
      <h3 className="wm-pn-sec">Asked for feedback</h3>
      {groups.asks.length ? (
        <ul className="wm-pn-ul">
          {groups.asks.map((s: Spot & { n: number }) => (
            <li key={s.id}>
              <button type="button" className="wm-pn-i" onClick={() => onJumpAsk(s.id)}>
                <Badge n={s.n} tone="ask" />
                <span className="wm-pn-b">
                  <span className="wm-pn-w">Waiting for your note · {s.id}</span>
                  {s.ask && <span className="wm-pn-tx wm-pn-q">{s.ask}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="wm-pn-empty">Every spot has a note.</p>
      )}
    </>
  );

  // with the toolbar there is nothing to press when there is nothing to list (the list's own element stays, for the frame of a popover opened by the panel)
  const nothing = mode !== "today" && !some && !sending;
  return (
    <>
      <button
        hidden={nothing}
        ref={trigger}
        type="button"
        className="wm-btn wm-pnotes-btn"
        data-adding={adding || undefined}
        title={kind === "done" ? "Done adding notes" : kind === "add" ? "Add a note" : mode === "changes" ? "Changes" : "Notes"}
        aria-label={kind === "done" ? "Done adding notes" : kind === "add" ? "Add a note" : sending ? "Sending…" : mode === "changes" && toSend > 0 ? changes : mode === "changes" && answered ? answered : said}
        aria-expanded={kind === "list" ? listOpen : undefined}
        {...({ popovertarget: kind === "list" ? id : undefined } as object)}
        onClick={(e) => {
          if (kind === "list") {
            focusAdd.current = !popoverOpen(popRef.current);
            return;
          }
          // (without this the press would also open the list: the button is drawn with its new target before the browser acts on the click)
          e.preventDefault();
          if (kind === "done") onDone();
          else onAdd();
        }}
      >
        <Icon size={14} aria-hidden="true" />
        {/* "Done" keeps its word in a narrow panel; the others keep their names */}
        <span className={kind === "done" || mode === "changes" ? undefined : "wm-blabel"}>{kind === "done" ? "Done" : kind === "add" ? "Add a note" : mode !== "changes" ? "Notes" : sending ? "Sending…" : toSend > 0 ? changes : (answered ?? "Notes")}</span>
        {kind === "list" && (mode !== "changes" || (toSend === 0 && !answered)) && (count > 0 || asked > 0) && (
          <span className="wm-pn-cnum" data-ask={count === 0 || undefined}>
            {count || asked}
          </span>
        )}
      </button>
      <dialog id={id} ref={popRef} className="wm-pmenu wm-pnotes" aria-label={mode === "changes" ? "Changes on this page" : "Notes on this page"} {...({ popover: "auto" } as object)}>
        <div className="wm-pn-h">
          <b>{mode === "changes" ? "Changes" : "Notes"}</b>
          <span className="wm-pn-c">{count === 0 ? "" : toSend > 0 ? `${toSend} to send` : "sent"}</span>
          <span className="wm-pspace" />
          <button
            ref={closeRef}
            type="button"
            className="wm-inl-x"
            aria-label="Close notes"
            onClick={() => {
              close();
              trigger.current?.focus();
            }}
          >
            ×
          </button>
        </div>
        {mode === "today" && (
          <button ref={addRef} type="button" className="wm-btn wm-pn-add" onClick={addFromList}>
            <MessageSquarePlus size={14} aria-hidden="true" />
            Add a note
          </button>
        )}
        <div className="wm-pn-l">
          {sentLine && sentLine.version === latest && (
            <p className="wm-pn-sent" role="status">
              <Check size={14} aria-hidden="true" />
              <span>
                {sentLine.text} It will come back as v{sentLine.version + 1} of this page.
              </span>
            </p>
          )}
          {checkFailure && pending && (
            <p className="wm-pn-check" role="alert">
              {CHECK_FAILED[checkFailure]}
            </p>
          )}
          {counts && (
            <p className="wm-pn-check" role="status">
              {counts}
            </p>
          )}
          {mode === "changes" && asksSection}
          <h3 className="wm-pn-sec">{mode === "changes" ? "Your changes" : "Your notes"}</h3>
          {groups.yours.length ? (
            <ul className="wm-pn-ul">{groups.yours.map((n) => item(n, noteState(n, shown) === "draft" ? "draft" : "sent", `${rowTitle(n)}${n.sent ? " · sent" : ""}`))}</ul>
          ) : (
            <p className="wm-pn-empty">{asked > 0 ? "No notes yet. Answer a question below, or add a note anywhere." : "No notes yet."}</p>
          )}
          {[...new Set(madeOn.map((n) => n.version))].map((v) => (
            <Fragment key={v}>
              <h3 className="wm-pn-sec">Made on v{v}</h3>
              <ul className="wm-pn-ul">{madeOn.filter((n) => n.version === v).map((n) => item(n, "draft", rowTitle(n)))}</ul>
            </Fragment>
          ))}
          {mode !== "changes" && asksSection}
          {groups.notPlaced.length > 0 && (
            <>
              <h3 className="wm-pn-sec">Not placed</h3>
              <ul className="wm-pn-ul">
                {groups.notPlaced.map((n) => (
                  <li key={n.n} className="wm-pn-np">
                    <Badge n={n.n} tone="unplaced" />
                    <span className="wm-pn-b">
                      <span className="wm-pn-w">
                        {rowTitle(n)} · not in v{shown}
                      </span>
                      {n.text.trim() && <span className="wm-pn-tx">{n.text.trim()}</span>}
                      <VoiceChip voices={n.voices} />
                      <button type="button" className="wm-pn-link" onClick={() => attachFromList(n.n)}>
                        Attach to a spot
                      </button>
                    </span>
                    <RemoveNote note={n} onRemove={() => removeRow(n.n)} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {groups.earlier.length > 0 && (
            <>
              <h3 className="wm-pn-sec">
                Earlier notes
                <button type="button" className="wm-pn-link wm-pn-hide" aria-expanded={!hideEarlier} onClick={() => setHideEarlier((h) => !h)}>
                  {hideEarlier ? "Show" : "Hide"}
                </button>
              </h3>
              {!hideEarlier && <ul className="wm-pn-ul">{groups.earlier.map((n) => item(n, noteState(n, shown) === "resolved" ? "resolved" : "sent", `${rowTitle(n)} · sent on v${n.sent?.version}`))}</ul>}
            </>
          )}
        </div>
      </dialog>
    </>
  );
}

// ---- the note being written ------------------------------------------------------------------------------------------------------------------------------------------------
/**
 * The note at a spot: the agent's question for a marked spot, a box for the words, a microphone (a stored voice note: its transcript lands in the box and its audio goes with the note), and Add note. Mounted per
 * spot (the panel keys it), opened as a popover over the page at the spot; Esc or a click outside drops what was not added. A note that was already sent is shown, not changed.
 */
export function NoteEditor({ edit, number, ask, asker, sessionId, frameRef, unsaved, onSave, onClose, onDismiss, onRemove, comment = false, keepRef, verdict, checkFailure, by = "The agent" }: {
  /** Who answered: "@dev". */
  by?: string;
  /** What became of this sent change on a newer version. */
  verdict?: Verdict;
  checkFailure?: keyof typeof CHECK_FAILED | null;
  /** A mockup's comment: titled "Comment", with Done and Remove. */
  comment?: boolean;
  /** Set while a comment holds words not added yet: what keeps them. */
  keepRef: MutableRefObject<(() => void) | null>;
  edit: Edit;
  number: number;
  ask: string | undefined;
  asker: string;
  sessionId: string;
  frameRef: RefObject<PageFrameHandle>;
  /** Set while the box holds words or a recording that are not added yet. */
  unsaved: MutableRefObject<boolean>;
  onSave: (text: string, voices: NoteVoice[], dismissed?: boolean) => void;
  /** The person closed it (×). */
  onClose: () => void;
  /** The browser closed it (a click elsewhere). */
  onDismiss: () => void;
  onRemove: (n: number) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const readOnly = edit.note?.sent != null;
  const [text, setText] = useState(edit.note?.text ?? "");
  const [voices, setVoices] = useState<NoteVoice[]>(edit.note?.voices ?? []);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const xRef = useRef<HTMLButtonElement>(null);
  const submitRef = useRef<() => void>(() => {});
  // the words are added with the button, never by the voice take ending: the transcript only lands in the box
  submitRef.current = () => {};
  // a second recorder beside the page's own composer: no keyboard shortcuts of its own (one take, not two)
  const voice = useLiteVoice({ input: text, setInput: setText, inputRef, submitRef, setError, setNotice, setTranscribing, sessionId, keybinds: false, onNote: (n) => setVoices((v) => [...v, { id: n.id, durationMs: n.durationMs }]) });
  const take = voice.voiceRecorder;
  const taking = voice.voiceRecording;

  // over the page at the spot, kept inside the window; shown in the top layer (the browser gives light dismiss and Esc)
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const f = frameRef.current?.rect();
    const left = (f?.left ?? 0) + edit.x + 18;
    const top = (f?.top ?? 0) + edit.y - 14;
    el.style.left = `${Math.max(8, Math.min(Math.round(left), window.innerWidth - NOTE_W - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(Math.round(top), window.innerHeight - 260))}px`;
    if (hasPopover()) el.showPopover();
    // a sent note has no box: focus goes to ×
    (inputRef.current ?? xRef.current)?.focus();
    // placed once, when it opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // closed by the browser (a click outside; Esc is the panel's): what was not added is dropped
    const onToggle = (e: Event) => {
      if ((e as ToggleEvent).newState !== "closed") return;
      // a mockup's comment keeps what was typed, as Done does
      if (keepRef.current) keepRef.current();
      else onDismiss();
    };
    el.addEventListener("toggle", onToggle);
    return () => el.removeEventListener("toggle", onToggle);
  }, [onDismiss, keepRef]);

  useEffect(() => {
    unsaved.current = !readOnly && (text.trim() !== (edit.note?.text.trim() ?? "") || voices.length !== (edit.note?.voices.length ?? 0) || taking || transcribing);
    keepRef.current = comment && unsaved.current ? () => onSave(text.trim(), voices, true) : null;
    return () => {
      unsaved.current = false;
      keepRef.current = null;
    };
  });

  const add = () => {
    // a comment left empty is simply not kept
    if (!comment && !text.trim() && voices.length === 0) {
      setError("Write a note, or record one, first.");
      inputRef.current?.focus();
      return;
    }
    onSave(text.trim(), voices);
  };

  return (
    <dialog ref={ref} className="wm-pnote-pop" aria-labelledby={titleId} {...({ popover: "auto" } as object)}>
      <div className="wm-pnote-h">
        <Badge n={number} tone={verdict ? verdictTone(verdict) : readOnly ? "sent" : "draft"} />
        <span id={titleId} className="wm-pnote-t">
          {comment ? "Comment" : (edit.note?.target?.name ?? spotTitle(edit.anchor))}
        </span>
        <button ref={xRef} type="button" className="wm-inl-x" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      {edit.lost && (
        <p className="wm-pnote-meta" role="status">
          Couldn’t switch the page back to {edit.lost}.
        </p>
      )}
      {ask && (
        <p className="wm-pnote-ask">
          <b>{asker} asks:</b> {ask}
        </p>
      )}
      {readOnly ? (
        <>
          {edit.note?.text.trim() && <p className="wm-pnote-words">{edit.note.text.trim()}</p>}
          <VoiceChip voices={voices} />
          <p className="wm-pnote-meta">Sent on v{edit.note?.sent?.version}.</p>
          {verdict && (
            <p className="wm-pnote-meta" role="status">
              <Outcome verdict={verdict} asker={by} />
              {verdict.due && checkFailure && ` ${CHECK_FAILED[checkFailure]}`}
            </p>
          )}
          {edit.note && (
            <div className="wm-pnote-f">
              <RemoveNote note={edit.note} onRemove={() => onRemove(edit.note!.n)} />
            </div>
          )}
        </>
      ) : (
        <>
          {taking ? (
            <RecordingRow phase={take.phase} elapsedMs={take.elapsedMs} liveWindowRef={take.liveWindowRef} discardArmed={take.discardArmed} onDiscard={take.requestDiscard} onPause={take.pause} onResume={take.resume} onSend={take.send} />
          ) : (
            <textarea
              ref={inputRef}
              className="wm-pnote-ta"
              aria-label="Your note"
              placeholder={comment ? "Say what should change" : "Type a note, or record one"}
              onKeyDown={(e) => {
                if (!comment || e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                add();
              }}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (error) setError(null);
              }}
            />
          )}
          <VoiceChip voices={voices} />
          <div className="wm-pnote-o" aria-live="polite">
            {error ? (
              <p role="alert" className="wm-err">
                {error}
              </p>
            ) : transcribing ? (
              <p role="status">Transcribing the recording…</p>
            ) : notice ? (
              <p role="status">{notice}</p>
            ) : null}
          </div>
          <div className="wm-pnote-f">
            {voice.voiceEnabled && <MicButton phase={take.phase} onStart={take.start} onStop={take.stop} onCancel={take.cancel} onSend={take.send} busy={voice.voiceProcessing} toggled />}
            {edit.note && <RemoveNote note={edit.note} onRemove={() => onRemove(edit.note!.n)} />}
            <span className="wm-pspace" />
            <button type="button" className="wm-btn wm-btn-p" disabled={taking || transcribing} onClick={add}>
              {comment ? "Done" : edit.note ? "Update note" : "Add note"}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
