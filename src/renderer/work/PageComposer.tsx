// The note under a page (HTML artifacts step 1, mockup `.cmp`, spec §4.D): ONE message about the whole page, typed or dictated, to whoever made it. It is the composer the routine report carries
// (`RoutineComposer`: the chat's own `InputArea` in its lightened form, with voice) without attachments, since the words go to a task as text.
//
// Where it goes is the box's to say (`artifacts:feedback-target`): the task that made the page (steered into its turn while it runs, a new round once it has finished: the box decides), a routine's page
// goes to the project's chat, a page made in a conversation goes back to that conversation. The line above the box says where before the send and the one under it after ("Sent to @dev · task #212.").
// A failed send keeps the words and says why. The message carries the same id across a retry, so a retry never makes a second message.
// There are no pins here (marked spots and free pins are a later step): this is the whole-page note only.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ArtifactFeedbackSent, ArtifactFeedbackTarget, ArtifactRow } from "../../shared/workTypes";
import { Button } from "../Button";
import type { Attachment } from "../chatShared";
import { errText } from "../agents/agentsView";
import { useLiteVoice } from "../hooks/useLiteVoice";
import { InputArea } from "../InputArea";
import { ComposerOutcome } from "../ComposerOutcome";
import { MeasureColumn } from "../MeasureColumn";
import { NOT_DRAWN } from "../RoutineComposer";
import { mintMessageId } from "../sendRetry";
import type { PendingScreenshot } from "../store";
import { sendFailure, tellProject, tellSession } from "./instruct";
import { clearIfUnchanged, getDraft, messageIdFor, setDraft } from "./pageDraftStore";
import { feedbackMessage, sentLine, toLine } from "./pageView";

/** What InputArea requires and a composer with no files never reads: the routine composer's list of inert props, and no attachments. */
const NOT_DRAWN_HERE = {
  ...NOT_DRAWN,
  attachments: [] as Attachment[],
  onRemoveAttachment: () => {},
  onAttachFiles: () => {},
  onPaste: () => {},
  pendingScreenshots: [] as PendingScreenshot[],
  onAcceptScreenshots: () => {},
  onDiscardScreenshot: () => {},
};

type Targeted = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; target: ArtifactFeedbackTarget };

/**
 * @param row     the version on screen
 * @param latest  the newest version's row id and number: the note goes to its producer and says which version it is about
 */
export function PageComposer({ row, shown, latest, lineage }: { row: ArtifactRow; shown: number; latest: { id: string; version: number }; /** the box's name for this page across its versions: the unsent note is kept under it (pageDraftStore.ts) */ lineage: string }) {
  // The unsent note lives in the draft store, keyed by the page: a new version, the version menu, a remount while the page is read again, or closing and reopening the panel keep it; another page never sees it
  const [input, setInputState] = useState(() => getDraft(lineage));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [targeted, setTargeted] = useState<Targeted>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<() => void>(() => {});
  const typed = useRef(input);
  const setInput = useCallback((v: string) => {
    typed.current = v;
    setInputState(v);
    setDraft(lineage, v);
  }, [lineage]);

  // where it goes: asked once per page (and again on Retry); the NEWEST version's producer is the one that gets the note
  useEffect(() => {
    let cancelled = false;
    setTargeted({ state: "loading" });
    Promise.resolve()
      .then(() => window.api.artifactsFeedbackTarget({ id: latest.id }))
      .then((target) => !cancelled && setTargeted({ state: "ready", target }))
      .catch((e) => !cancelled && setTargeted({ state: "error", message: errText(e) }));
    return () => {
      cancelled = true;
    };
  }, [latest.id, attempt]);

  // another page is another note: its own words (none, or what was typed there before), and the last page's confirmation goes
  const shownLineage = useRef(lineage);
  useEffect(() => {
    if (shownLineage.current === lineage) return;
    shownLineage.current = lineage;
    typed.current = getDraft(lineage);
    setInputState(typed.current);
    setError(null);
    setNotice(null);
  }, [lineage]);

  const target = targeted.state === "ready" ? targeted.target : null;

  // the recording is stored under the conversation the page was made in, else under the page's own id
  const voice = useLiteVoice({ input, setInput, inputRef, submitRef, setError, setNotice, setTranscribing, sessionId: row.sessionId ?? row.id });

  const submit = useCallback(async () => {
    if (sending || !target) return;
    const sentDraft = input;
    if (!sentDraft.trim()) return;
    const text = feedbackMessage({ title: row.title, shown, latest: latest.version, artifactId: row.id, text: sentDraft });
    // one message id per text: the same words sent again after a failure are the same message
    const messageId = messageIdFor(lineage, text, mintMessageId);
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      let sent: ArtifactFeedbackSent | null = null;
      if (target.to === "task") sent = await window.api.artifactsSendFeedback({ id: latest.id, text, messageId });
      else if (target.to === "project") await tellProject(row.project, text, messageId);
      else await tellSession(target.sessionId, text, messageId);
      // only the draft that was sent is cleared: words typed while it was in flight stay for the next one
      clearIfUnchanged(lineage, sentDraft);
      if (typed.current === sentDraft) setInput("");
      setNotice(sentLine(target, row.projectName, sent));
    } catch (e) {
      setError(`Couldn't send — ${target.to === "task" ? errText(e) : sendFailure(e)}`);
    } finally {
      setSending(false);
    }
  }, [sending, target, input, row, shown, latest, lineage, setInput]);
  submitRef.current = () => void submit();

  return (
    <div className="wm-pcomposer" data-testid="page-composer">
      <MeasureColumn>
        <div className="wm-pto text-meta">
          {targeted.state === "error" ? (
            <span role="alert" className="wm-err">
              Couldn’t tell where a note goes — {targeted.message}{" "}
              <Button tone="default" onClick={() => setAttempt((n) => n + 1)}>
                Retry
              </Button>
            </span>
          ) : target ? (
            <span>To {toLine(target, row.projectName)}, as one message</span>
          ) : (
            <span className="text-text-faint">Finding who made this page…</span>
          )}
        </div>
        <ComposerOutcome error={error} notice={notice} transcribing={transcribing} />
      </MeasureColumn>
      <InputArea
        {...NOT_DRAWN_HERE}
        lite
        hideAttach
        input={input}
        setInput={(v) => {
          setInput(v);
          if (error) setError(null);
        }}
        inputRef={inputRef}
        submit={() => void submit()}
        sendBusy={sending || !target}
        sendLabel="Send feedback on this page"
        placeholder="Feedback on the whole page…"
        metaHint="Sent with the page’s name and version"
        voice={voice}
      />
    </div>
  );
}
