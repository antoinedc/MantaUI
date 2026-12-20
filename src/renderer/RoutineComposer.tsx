// ===== The composer under a routine's report =====
//
// Routines as background jobs of the project chat (docs/superpowers/specs/2026-12-14-routine-runs-as-project-chat-jobs.md §6.2):
// the report is a thing to act on, and the place to act is the project chat. This is the chat's own composer (InputArea) in its
// lightened form (`lite`): no model picker, plan chip, trust row, slash commands, background run, handoff mode or ⏰/🔑/🪝 — all of
// those act on the session a composer sits in, and this one sends to ANOTHER chat. The text box, voice dictation and attachments stay.
//
// Sending posts the person's words and the report into the project chat as the person's own message (`routines:send-to-chat`) and
// Manta answers there. The outcome is always visible: a confirmation line when it went, an error line (and the text kept) when it
// didn't. It sits OUTSIDE the scroller it is pinned under, as the last item of a flex column, so it never scrolls away.

import { useCallback, useEffect, useRef, useState } from "react";
import type { Routine, RoutineRun } from "../shared/routines";
import { InputArea } from "./InputArea";
import { MeasureColumn } from "./MeasureColumn";
import { splitSendableAttachments, type Attachment } from "./chatShared";
import { useComposerAttachments } from "./hooks/useComposerAttachments";
import { useVoice } from "./hooks/useVoice";
import { useStore } from "./store";
import { basename } from "./routinesView";

/** The props InputArea requires but never reads in `lite` mode (each belongs to a control the lightened composer does not draw). */
export const NOT_DRAWN = {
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
} as const;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function RoutineComposer({ run, routine, onSent }: { run: RoutineRun; routine: Routine; onSent?: () => void }) {
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const submitRef = useRef<() => void>(() => {});
  const groqApiKey = useStore((s) => s.groqApiKey);
  const projectName = routine.projectName ?? basename(routine.directory);

  const voice = useVoice({
    input,
    setInput,
    inputRef,
    submitRef,
    setSendError: setError,
    setSystemNotice: setNotice,
    groqApiKey,
    // the recording is stored under the run's own session (the chat it is sent to is not known until it is sent)
    sessionId: run.sessionID ?? run.id,
    setPendingVoiceNote: (p) => {
      setTranscribing(p != null && !p.error);
      if (p?.error) setError(`Couldn't transcribe the recording — ${p.error}`);
    },
    setVoiceNotes: () => {},
  });
  const files = useComposerAttachments({ uploadProjectName: `routine-${routine.id}`, setAttachments });

  const submit = useCallback(async () => {
    if (sending) return;
    if (attachments.some((a) => a.status === "uploading")) {
      setError("Wait for attachments to finish uploading.");
      return;
    }
    const { sent, media } = splitSendableAttachments(attachments);
    // a file that is not an image or a PDF travels as an `@path` the chat's model reads, as in the chat composer
    const pathRefs = sent.filter((a) => a.asPathRef).map((a) => `@${a.remotePath}`);
    const typed = input.trim();
    const text = [typed, pathRefs.join(" ")].filter(Boolean).join(" ");
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      const r = await window.api.routinesSendToChat({ runId: run.id, text, ...(media.length > 0 ? { files: media } : {}) });
      // only the draft that was sent is cleared: words typed and files attached while the send was in flight stay for the next one
      setInput((now) => (now === input ? "" : now));
      const sentIds = new Set(sent.map((a) => a.id));
      setAttachments((now) => now.filter((a) => !sentIds.has(a.id)));
      setNotice(`Sent to the ${r.chatName} chat.`);
      onSent?.();
    } catch (e) {
      setError(`Couldn't send — ${errText(e)}`);
    } finally {
      setSending(false);
    }
  }, [sending, attachments, input, run.id, onSent]);
  submitRef.current = () => void submit();

  // a new run is a new report: nothing typed for another one is carried over, and the old confirmation goes
  useEffect(() => {
    setInput("");
    setAttachments([]);
    setError(null);
    setNotice(null);
  }, [run.id]);

  return (
    <div className="manta-routine-composer shrink-0 border-t border-border-subtle bg-bg" data-testid="routine-composer">
      <MeasureColumn>
        {/* The outcome of the last send or voice take: a polite status for what worked, an alert for what did not. */}
        <div className="min-h-5 pt-2 text-meta">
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
        input={input}
        setInput={(v) => {
          setInput(v);
          if (error) setError(null);
        }}
        inputRef={inputRef}
        submit={() => void submit()}
        sendBusy={sending}
        sendLabel="Send the report to the chat"
        placeholder="Say what to do about it, or just send the report…"
        metaHint={`Sends this report to the ${projectName} chat`}
        voice={voice}
        attachments={attachments}
        onRemoveAttachment={files.removeAttachment}
        onAttachFiles={(list) => void files.addDroppedFiles(list)}
        onPaste={files.onPaste}
        pendingScreenshots={files.pendingScreenshots}
        onAcceptScreenshots={files.acceptScreenshots}
        onDiscardScreenshot={(id) => files.removePendingScreenshots([id])}
      />
    </div>
  );
}
