# Voice / speech-to-text

Read this on demand: mic button, voice.ts, Groq. Moved out of the root AGENTS.md with the text unchanged.

## Voice / speech-to-text (Groq)

Push-to-talk mic button in the chat input. Hold = record, release = send to
transcription; tap toggles recording on/off. The transcript is inserted at
the caret as plain dictation. **There is no command/classifier mode.** The
former rules-first classifier, its Groq LLM fallback, `VoiceAction`
dispatch, and the `manta-voice-app-action` `CustomEvent` were removed from
the codebase — `src/shared/voiceClassifier.mjs` and the `voiceCommandModel`
setting no longer exist. Do not reintroduce them.

**Audio pipeline (identical on both transports):**
1. `useVoiceRecorder` (`src/renderer/voice.ts`) drives a `MediaRecorder`
   over `getUserMedia({audio:true})`. Mime selection prefers
   `audio/webm;codecs=opus` (Chromium), falls back to `audio/mp4` (iOS
   WKWebView — the only thing Apple ships).
2. On release, `window.api.voiceTranscribe({buffer, mime})` ships the
   `ArrayBuffer` to main/server. The mobile HTTP shim base64-encodes the
   buffer because the RPC body is JSON; `rpc.mjs` decodes back to a
   `Buffer`.
3. `src/shared/groq.mjs` (a transcription-only client — it exports exactly
   `filenameFor` and `transcribeAudio`, no chat/completions call) POSTs
   multipart to `https://api.groq.com/openai/v1/audio/transcriptions`
   with the configured key + model (default `whisper-large-v3-turbo`).

The Groq API key stays on main/server — the renderer only ever sends audio
bytes and receives the transcript back.

**Settings:** `groqApiKey` (gates the mic button — empty = hidden) and
`voiceTranscriptionModel`. Both live in AppConfig and the store; UI in
`Settings.tsx` and `MobileSettings.tsx`. Stored plaintext, same as other
MantaUI credentials.

**Mobile permissions:** `RECORD_AUDIO` + `MODIFY_AUDIO_SETTINGS` in
`mobile/android/.../AndroidManifest.xml`; `NSMicrophoneUsageDescription`
in `mobile/ios/.../Info.plist`. Without these the first
`getUserMedia({audio:true})` call insta-rejects with `NotAllowedError`
before the OS prompt fires.

**Pure helpers (tested):** recording + timing in `src/renderer/voice.ts`
(tested by `src/renderer/voice.test.ts`): `VoicePhase`, `VoiceArtifact`,
`elapsedReset/Current/Pause/Resume`, `nearLimitAt`, `isTooShort`,
`pickRecorderMime`, `useVoiceRecorder`. (`fuzzyMatchModel` lives in
`src/shared/modelGuide.mjs`, used by app control — it is not part of the
recorder and is not exported from `voice.ts`.)

**Locked decisions (recorder):**
- **`MediaRecorder.start(250)` timeslice** — without it, iOS WKWebView
  17.x sometimes delivers the final `dataavailable` AFTER `onstop`,
  leaving an empty chunks array. 250ms forces periodic emission. The
  chunks just concatenate in the Blob constructor.
- **Cancel checked AFTER `getUserMedia` resolves** — a fast press
  release (cancel before mic permission resolves) used to leave the
  recorder running until the 60s `maxDurationMs` cap. We check
  `cancelledRef.current` between the await and the recorder
  construction; if true, tear the stream tracks down and bail.
- **Phase guard uses a ref, not state** — `phaseRef.current` is
  updated synchronously by `setPhaseSync` so two `pointerdown` events
  inside the same React commit can't both pass the re-entrancy guard.
- Batch transcription (no streaming) — Groq's HTTP API has no native
  streaming STT endpoint and short clips return in ~200-500ms. Don't
  reintroduce a chunked-streaming spike; it under-delivered vs the
  added complexity in spike testing.

