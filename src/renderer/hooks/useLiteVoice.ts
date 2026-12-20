// The voice of the lightened composers (the one under a routine's report, the one under a page): `useVoice` with the pieces those two share. The recording is stored under `sessionId` (neither composer sits in
// the conversation its words go to), a failed transcription is the composer's own error line, and there are no per-session voice notes to list.

import type { RefObject } from "react";
import { useStore } from "../store";
import { useVoice } from "./useVoice";

export function useLiteVoice({ input, setInput, inputRef, submitRef, setError, setNotice, setTranscribing, sessionId }: {
  input: string;
  setInput: (v: string) => void;
  inputRef: RefObject<HTMLTextAreaElement>;
  submitRef: RefObject<() => void>;
  setError: (e: string | null) => void;
  setNotice: (n: string | null) => void;
  setTranscribing: (on: boolean) => void;
  sessionId: string;
}) {
  const groqApiKey = useStore((s) => s.groqApiKey);
  return useVoice({
    input,
    setInput,
    inputRef,
    submitRef,
    setSendError: setError,
    setSystemNotice: setNotice,
    groqApiKey,
    sessionId,
    setPendingVoiceNote: (p) => {
      setTranscribing(p != null && !p.error);
      if (p?.error) setError(`Couldn't transcribe the recording — ${p.error}`);
    },
    setVoiceNotes: () => {},
  });
}
