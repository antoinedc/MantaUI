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
import { errText } from "../agents/agentsView";
import { useVoice } from "../hooks/useVoice";
import { InputArea } from "../InputArea";
import { MeasureColumn } from "../MeasureColumn";
import { mintMessageId } from "../sendRetry";
import { useStore } from "../store";
import { sendFailure, tellProject, tellSession } from "./instruct";
import { feedbackMessage, sentLine, toLine } from "./pageView";

/** The props InputArea requires but never reads in `lite` mode (each belongs to a control the lightened composer does not draw). */
const NOT_DRAWN = {
  modelLabel: null,
  chatAutoAllow: false,
  setChatAutoAllow: async () => {},
  models: null,
  modelOverride: null,
  defaultModel: null,
  auto: false,
  activeProviderID: null,
  deactivatedMainModels: [] as string[],
  optInModels: [] as string[],
  onOptInModel: () => {},
  onOpenModels: () => {},
  onSelectModel: () => {},
  onSelectEffort: () => {},
  plan: { available: false, on: false, hidden: true, title: "" },
  onTogglePlan: () => {},
  scheduleCount: 0,
  onSchedules: () => {},
  onSecrets: () => {},
  onWebhooks: () => {},
  typeaheadOpen: false,
  typeaheadExactMatch: false,
  onTypeaheadConfirm: () => {},
  onTypeaheadMove: () => {},
  onTypeaheadCancel: () => {},
  onHistoryUp: () => {},
  onHistoryDown: () => {},
  onQueuePop: () => {},
  abort: () => {},
  running: false,
  refreshing: false,
  attachments: [],
  onRemoveAttachment: () => {},
  onAttachFiles: () => {},
  onPaste: () => {},
  pendingScreenshots: [],
  onAcceptScreenshots: () => {},
  onDiscardScreenshot: () => {},
} as const;

type Targeted = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; target: ArtifactFeedbackTarget };

/**
 * @param row     the version on screen
 * @param latest  the newest version's row id and number: the note goes to its producer and says which version it is about
 */
export function PageComposer({ row, shown, latest }: { row: ArtifactRow; shown: number; latest: { id: string; version: number } }) {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [targeted, setTargeted] = useState<Targeted>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<() => void>(() => {});
  // one message id per draft: the same words sent again after a failure are the same message
  const pending = useRef<{ text: string; id: string } | null>(null);
  const groqApiKey = useStore((s) => s.groqApiKey);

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

  // another page is another note: nothing typed for the last one is carried over, and its confirmation goes
  const lineage = latest.id;
  useEffect(() => {
    setInput("");
    setError(null);
    setNotice(null);
    pending.current = null;
  }, [lineage]);

  const target = targeted.state === "ready" ? targeted.target : null;

  const voice = useVoice({
    input,
    setInput,
    inputRef,
    submitRef,
    setSendError: setError,
    setSystemNotice: setNotice,
    groqApiKey,
    // the recording is stored under the conversation the page was made in, else under the page's own id
    sessionId: row.sessionId ?? row.id,
    setPendingVoiceNote: (p) => {
      setTranscribing(p != null && !p.error);
      if (p?.error) setError(`Couldn't transcribe the recording — ${p.error}`);
    },
    setVoiceNotes: () => {},
  });

  const submit = useCallback(async () => {
    if (sending || !target) return;
    const typed = input.trim();
    if (!typed) return;
    const text = feedbackMessage({ title: row.title, shown, latest: latest.version, artifactId: row.id, text: typed });
    if (pending.current?.text !== text) pending.current = { text, id: mintMessageId() };
    const messageId = pending.current.id;
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      let sent: ArtifactFeedbackSent | null = null;
      if (target.to === "task") sent = await window.api.artifactsSendFeedback({ id: latest.id, text, messageId });
      else if (target.to === "project") await tellProject(row.project, text, messageId);
      else await tellSession(target.sessionId, text, messageId);
      // only the draft that was sent is cleared: words typed while it was in flight stay for the next one
      setInput((now) => (now === input ? "" : now));
      pending.current = null;
      setNotice(sentLine(target, row.projectName, sent));
    } catch (e) {
      setError(`Couldn't send — ${target.to === "task" ? errText(e) : sendFailure(e)}`);
    } finally {
      setSending(false);
    }
  }, [sending, target, input, row, shown, latest]);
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
        <div className="min-h-5 text-meta">
          {error ? (
            <p role="alert" className="text-danger">
              {error}
            </p>
          ) : (
            <p role="status" className="text-text-faint">
              {transcribing ? "Transcribing the recording…" : (notice ?? "")}
            </p>
          )}
        </div>
      </MeasureColumn>
      <InputArea
        {...NOT_DRAWN}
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
