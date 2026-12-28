// ===== useVoice =====
//
// Extracted from ChatPanel.tsx (BET-64). Wraps `useVoiceRecorder` from
// `./voice.ts` and adds the dictation-only behaviour, keybinds, gating, and
// (BET-836) the recording composer's discard-confirmation + a11y
// announcements. Orchestration lives HERE, on top of the recorder's
// onComplete artifact: we transcribe via `voice:transcribe`, insert into the
// composer at the caret, and keep the desktop keyboard driving the session.
//
// The hook owns:
//   - The voiceRecorder instance (via useVoiceRecorder)
//   - The desktop voice keybinds (CmdOrCtrl+Shift+M / Enter / Space / Esc)
//   - The voiceEnabled gate (groqApiKey + MediaRecorder support)
//   - The transcription step (recorder hands back {blob, mime, peaks})
//   - The discard-with-confirmation state (BET-836)
//   - The aria-live announcements for the recording lifecycle (BET-836)
//
// No Electron-only deps — only `window.api.*`, which the mobile HTTP server
// shims.

import { useCallback, useEffect, useRef, useState } from "react";
import { useVoiceRecorder } from "../voice";
import type { VoiceArtifact, VoicePhase } from "../voice";
import { VOICE_TAP_HOLD_MS, VOICE_CONFIRM_DISCARD_MS } from "../../shared/waveform.mjs";
import { IS_MAC } from "../platform";
import type { VoiceNoteRecord } from "../../shared/types";
import type { PendingVoiceNote } from "../VoiceNote";
import { useInCall } from "../voiceCall/call";

export type Voice = {
  voiceEnabled: boolean;
  voiceRecording: boolean;
  voiceProcessing: boolean;
  // Shown in the visually-hidden aria-live region (Recording started / paused /
  // resumed / discarded). Not a timer — the timer must never live in a region.
  voiceAnnouncement: string;
  voiceRecorder: {
    phase: VoicePhase;
    elapsedMs: number;
    nearLimit: boolean;
    lastError: string | null;
    liveWindowRef: React.RefObject<Float32Array>;
    start: () => void;
    pause: () => void;
    resume: () => void;
    // Stop the take and submit the transcript — the send button, Enter, a
    // push-to-talk release.
    send: () => void;
    // End the take WITHOUT submitting — transcribe and insert at the caret
    // only. The non-toggled dictation mic (release-to-insert) uses this.
    stop: () => void;
    // Discard, subject to the confirmation rule under VOICE_CONFIRM_DISCARD_MS.
    requestDiscard: () => void;
    // Immediate discard (OS gesture abort — the pointer-cancel path).
    cancel: () => void;
    discardArmed: boolean;
  };
};

export function useVoice(params: {
  input: string;
  setInput: (v: string) => void;
  inputRef: React.RefObject<HTMLTextAreaElement>;
  submitRef: React.RefObject<() => void>;
  /** Sends a take's words as their own message, leaving the composer as it is: used when the composer changed while the take was transcribed. */
  sendAloneRef?: React.RefObject<(text: string) => void>;
  setSendError: (e: string | null) => void;
  setSystemNotice: (n: string | null) => void;
  groqApiKey: string;
  // BET-837 voice notes: the send flow lives HERE (it owns onComplete), but
  // the pending row + the session's voiceNotes are ChatPanel state — so the
  // setters are injected rather than re-implemented in the hook.
  sessionId: string;
  setPendingVoiceNote: (p: PendingVoiceNote | null) => void;
  setVoiceNotes: React.Dispatch<React.SetStateAction<VoiceNoteRecord[]>>;
  // The desktop keyboard shortcuts (CmdOrCtrl+Shift+M, Enter, Space, Esc while a take is active) belong to ONE composer at a time. A second recorder on the same screen (the note popover on a page, next to the
  // page's own composer) turns them off, so the shortcut starts one take, not two. Default on.
  keybinds?: boolean;
  /** The box paused this composer (a handoff is running): no take starts, and one that ends goes to the text box unsent. */
  paused?: boolean;
}): Voice {
  const {
    input,
    setInput,
    inputRef,
    submitRef,
    sendAloneRef,
    setSendError,
    setSystemNotice,
    groqApiKey,
    sessionId,
    setPendingVoiceNote,
    setVoiceNotes,
    keybinds = true,
    paused = false,
  } = params;
  const pausedRef = useRef(paused);
  const inCall = useInCall();
  pausedRef.current = paused;

  // When the user presses Enter, or ends a push-to-talk hold (the
  // CmdOrCtrl+Shift+M shortcut or a mic hold-release), WHILE the desktop voice
  // recorder is active, we want the transcribed text to land in the composer
  // AND immediately submit, in one keystroke.
  const submitAfterTranscribeRef = useRef(false);
  // Transcription in flight — the recorder's own phases don't include
  // "processing" (that is our business now), so we track it here for the UI.
  const [transcribing] = useState(false);

  // Discard-with-confirmation state (BET-836). Under VOICE_CONFIRM_DISCARD_MS
  // the first discard discards immediately; at or above it the first discard
  // ARMS (the trash button reads "Discard?"), and a second discard within the
  // window confirms. Anything else cancels the arming.
  const [discardArmed, setDiscardArmed] = useState(false);
  const [voiceAnnouncement, setVoiceAnnouncement] = useState("");
  const discardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unarmDiscard = useCallback(() => {
    if (discardTimerRef.current) {
      clearTimeout(discardTimerRef.current);
      discardTimerRef.current = null;
    }
    setDiscardArmed(false);
  }, []);

  // A transcript returns after renders this callback never saw: always read the composer as it is now.
  const latestInputRef = useRef(input);
  latestInputRef.current = input;

  // Insert text at the caret, mirroring the composer's append behaviour.
  const insertAtCaret = (text: string) => {
    const input = latestInputRef.current;
    const el = inputRef.current;
    if (el) {
      const start = el.selectionStart ?? input.length;
      const end = el.selectionEnd ?? input.length;
      const prefix = input.slice(0, start);
      const suffix = input.slice(end);
      const sep = prefix && !prefix.endsWith(" ") ? " " : "";
      const tail = suffix && !suffix.startsWith(" ") ? " " : "";
      const next = `${prefix}${sep}${text}${tail}${suffix}`;
      setInput(next);
      setTimeout(() => {
        if (!inputRef.current) return;
        const pos = (prefix + sep + text).length;
        try {
          inputRef.current.focus();
          inputRef.current.setSelectionRange(pos, pos);
        } catch { /* ignore */ }
      }, 0);
    } else {
      setInput(input ? `${input} ${text}` : text);
    }
  };

  const voiceRecorder = useVoiceRecorder({
    onComplete: async (artifact: VoiceArtifact) => {
      // BET-837 send flow. One POST /api/voice stores the clip AND transcribes
      // it. The pending row appears instantly so the COMPOSER returns to idle
      // immediately — it is never blocked on the network. The waveform is fully
      // formed the moment the take ends, which is what makes the wait read as
      // "almost done". On success the note is appended to voiceNotes, the
      // pending row clears, and the transcript goes through the EXISTING
      // submit() so slash handling, model resolution and attachments all behave
      // normally.
      //
      // NOTE on `transcribing`/`voiceProcessing`: deliberately NOT set here.
      // Holding it (even true-then-false-in-finally) kept `busy` on the mic
      // buttons across the whole upload+transcribe round trip, which is exactly
      // the network block the pending row exists to eliminate. The pending row
      // is the wait signal; the composer stays fully idle from the moment the
      // take ends.
      // Whether THIS take is to be sent, and the composer as it was when the take ended.
      const askedToSend = submitAfterTranscribeRef.current;
      submitAfterTranscribeRef.current = false;
      const pausedAtEnd = pausedRef.current;
      const draftAtEnd = latestInputRef.current;
      const peaks = artifact.peaks;
      const durationMs = artifact.durationMs;
      setPendingVoiceNote({ peaks, durationMs });
      try {
        const buffer = await artifact.blob.arrayBuffer();
        const res = await window.api.voiceUploadNote({
          sessionId,
          buffer,
          mime: artifact.mime,
          durationMs,
          peaks,
        });
        if (!res.ok) {
          if (res.status === 409) {
            // Stored but transcription failed — keep the pending row and its
            // note id so the user can Retry. Do NOT clear the row, do NOT
            // discard the audio.
            setPendingVoiceNote({ peaks, durationMs, noteId: res.id, error: res.error });
          } else {
            // Non-409 failure — drop the pending row and surface the error.
            setPendingVoiceNote(null);
            setSendError(res.error || `Voice upload failed (${res.status})`);
          }
          return;
        }
        setVoiceNotes((prev) => [...prev, res.note]);
        setPendingVoiceNote(null);
        const text = res.note.transcript.trim();
        if (!text) {
          // Pipeline worked but Groq heard no speech (silence / too quiet).
          // Surface it so the release isn't a silent no-op.
          setSystemNotice(
            "Didn't catch any speech. Try again, a little louder or closer to the mic.",
          );
          return;
        }
        // A take that ended, or whose words arrive, while paused is left in the text box.
        const sendIt = askedToSend && !pausedAtEnd && !pausedRef.current;
        if (sendIt && sendAloneRef && latestInputRef.current !== draftAtEnd) {
          sendAloneRef.current?.(text);
          return;
        }
        insertAtCaret(text);
        if (sendIt) setTimeout(() => submitRef.current?.(), 0);
      } catch (e) {
        setPendingVoiceNote(null);
        setSendError(e instanceof Error ? e.message : String(e));
      }
    },
    onError: (e) => {
      submitAfterTranscribeRef.current = false;
      setSendError(e.message);
    },
    onEmpty: (reason) => {
      submitAfterTranscribeRef.current = false;
      setSystemNotice(
        reason === "too-short"
          ? "Didn't catch that — the recording was too short. Hold a bit longer."
          : "Didn't catch any speech. Try again, a little louder or closer to the mic.",
      );
    },
    onWarning: (msg) => {
      setSystemNotice(msg);
    },
  });

  const voiceEnabled =
    !!groqApiKey &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined";

  const voicePhaseRef = useRef(voiceRecorder.phase);
  voicePhaseRef.current = voiceRecorder.phase;
  const voiceElapsedMsRef = useRef(voiceRecorder.elapsedMs);
  voiceElapsedMsRef.current = voiceRecorder.elapsedMs;

  // Announcement + discard wrappers around the recorder's primitives. Every
  // public action (start/pause/resume/send/stop/cancel/discard) clears any
  // pending discard-arming and, where it begins a lifecycle transition,
  // announces it in the polite aria-live region.
  const start = useCallback(() => {
    if (pausedRef.current) return;
    unarmDiscard();
    setVoiceAnnouncement("Recording started");
    voiceRecorder.start();
  }, [voiceRecorder, unarmDiscard]);
  const pause = useCallback(() => {
    unarmDiscard();
    setVoiceAnnouncement("Recording paused");
    voiceRecorder.pause();
  }, [voiceRecorder, unarmDiscard]);
  const resume = useCallback(() => {
    unarmDiscard();
    setVoiceAnnouncement("Recording resumed");
    voiceRecorder.resume();
  }, [voiceRecorder, unarmDiscard]);
  const send = useCallback(() => {
    unarmDiscard();
    submitAfterTranscribeRef.current = true;
    voiceRecorder.stop();
  }, [voiceRecorder, unarmDiscard]);
  const stop = useCallback(() => {
    unarmDiscard();
    voiceRecorder.stop();
  }, [voiceRecorder, unarmDiscard]);
  const cancel = useCallback(() => {
    unarmDiscard();
    voiceRecorder.cancel();
  }, [voiceRecorder, unarmDiscard]);
  const requestDiscard = useCallback(() => {
    const phase = voicePhaseRef.current;
    if (phase !== "recording" && phase !== "paused") return;
    if (discardArmed) {
      // Second discard within the window — confirm.
      unarmDiscard();
      setVoiceAnnouncement("Recording discarded");
      voiceRecorder.cancel();
      return;
    }
    if (voiceElapsedMsRef.current < VOICE_CONFIRM_DISCARD_MS) {
      // Short take — discard immediately.
      setVoiceAnnouncement("Recording discarded");
      voiceRecorder.cancel();
      return;
    }
    // Long take — arm.
    setDiscardArmed(true);
    discardTimerRef.current = setTimeout(unarmDiscard, 3000);
  }, [discardArmed, unarmDiscard, voiceRecorder]);

  // "Anything else cancels the arming": leaving recording/paused unarms.
  useEffect(() => {
    const phase = voiceRecorder.phase;
    if (phase !== "recording" && phase !== "paused" && discardArmed) {
      unarmDiscard();
    }
  }, [voiceRecorder.phase, discardArmed, unarmDiscard]);

  // Stop cleanly: clear the arming timer on unmount.
  useEffect(() => {
    return () => {
      if (discardTimerRef.current) clearTimeout(discardTimerRef.current);
    };
  }, []);

  const voiceStartRef = useRef(start);
  voiceStartRef.current = start;
  const voiceStopRef = useRef(stop);
  voiceStopRef.current = stop;
  const voiceSendRef = useRef(send);
  voiceSendRef.current = send;
  const voicePauseRef = useRef(pause);
  voicePauseRef.current = pause;
  const voiceResumeRef = useRef(resume);
  voiceResumeRef.current = resume;
  const voiceRequestDiscardRef = useRef(requestDiscard);
  voiceRequestDiscardRef.current = requestDiscard;
  // Timestamp the shortcut's keydown so keyup can decide tap-vs-hold.
  const voiceKeyDownAtRef = useRef<number | null>(null);

  const voiceRecording =
    voiceRecorder.phase === "recording" ||
    voiceRecorder.phase === "requesting" ||
    voiceRecorder.phase === "paused";
  const voiceProcessing = transcribing;

  // Desktop voice keybinds (CmdOrCtrl+Shift+M / Enter / Space / Esc).
  //
  // CmdOrCtrl+Shift+M mirrors the mic button's tap-versus-hold model:
  //   keydown while idle → start recording immediately (never wait for the
  //                        threshold — that would swallow the first
  //                        quarter-second of speech) and timestamp the press.
  //   keyup while a take → held >= VOICE_TAP_HOLD_MS → it was push-to-talk →
  //                        stop and send (insert at the caret). Held <
  //                        threshold → it was a tap → stay recording (toggle
  //                        stays ON).
  //   keydown while recording/paused → stop and send (tap toggles OFF).
  // Enter stops+submits; Space pauses/resumes (only while the composer
  // textarea is NOT focused, so typing a space never pauses); Esc discards
  // (with confirmation above VOICE_CONFIRM_DISCARD_MS). Enter/Space/Esc
  // stopPropagation while a take is active so the composer's own handlers do
  // not also fire.
  useEffect(() => {
    // (during a voice call the composer is off screen: a take started by the shortcut would record unseen)
    if (!voiceEnabled || !keybinds || inCall) return;

    const isShortcut = (e: KeyboardEvent) => {
      if (e.altKey || !e.shiftKey) return false;
      if (e.key.toLowerCase() !== "m") return false;
      // CmdOrCtrl = meta on macOS, ctrl elsewhere.
      return IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    };

    const takeActive = () => {
      const p = voicePhaseRef.current;
      return p === "requesting" || p === "recording" || p === "paused";
    };
    // The shortcut's end-a-take path: stop and insert at the caret (dictate),
    // but do NOT auto-submit — Enter is the act of sending.
    const stopAndSendShortcut = () => {
      submitAfterTranscribeRef.current = false;
      voiceStopRef.current();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const phase = voicePhaseRef.current;
        if (phase === "recording" || phase === "requesting" || phase === "paused") {
          // keydown while a take is active → tap toggles OFF: stop and send.
          voiceKeyDownAtRef.current = null;
          stopAndSendShortcut();
        } else if (phase === "idle" || phase === "error") {
          // keydown while idle → start immediately + timestamp for tap/hold.
          voiceKeyDownAtRef.current = performance.now();
          void voiceStartRef.current();
        }
        return;
      }
      if (!takeActive()) return;
      if (
        e.key === "Enter" &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const p = voicePhaseRef.current;
        if (p !== "recording" && p !== "paused") return;
        e.preventDefault();
        e.stopPropagation();
        voiceSendRef.current();
        return;
      }
      if (
        e.key === " " &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        // Space pauses/resumes but never while the composer textarea is
        // focused — typing a space into the message must not pause a take.
        if (inputRef.current && document.activeElement === inputRef.current) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (voicePhaseRef.current === "recording") voicePauseRef.current();
        else if (voicePhaseRef.current === "paused") voiceResumeRef.current();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        submitAfterTranscribeRef.current = false;
        voiceRequestDiscardRef.current();
        return;
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!isShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const downAt = voiceKeyDownAtRef.current;
      voiceKeyDownAtRef.current = null;
      if (downAt == null) return;
      if (!takeActive()) return;
      const held = performance.now() - downAt;
      if (held >= VOICE_TAP_HOLD_MS) {
        // It was push-to-talk → stop and send (insert at the caret).
        stopAndSendShortcut();
      }
      // else: it was a tap → stay recording (toggle stays ON).
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [voiceEnabled, keybinds, inCall, inputRef]);

  return {
    voiceEnabled,
    voiceRecording,
    voiceProcessing,
    voiceAnnouncement,
    voiceRecorder: {
      phase: voiceRecorder.phase,
      elapsedMs: voiceRecorder.elapsedMs,
      nearLimit: voiceRecorder.nearLimit,
      lastError: voiceRecorder.lastError,
      liveWindowRef: voiceRecorder.liveWindowRef,
      start,
      pause,
      resume,
      send,
      stop,
      requestDiscard,
      cancel,
      discardArmed,
    },
  };
}
