// The call's bar (spec §2): the state, the last thing heard or said, Mute, Type and End. It sits in the layout at the foot of the main area; a modal surface makes everything outside it
// unreachable, so each one draws a `VoiceSlot` at its own foot and only the topmost slot draws the bar. With no call every slot draws nothing.

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { TEXT_MAX } from "../../shared/voiceWire.mjs";
import { useVoiceLanguage } from "./availability";
import { endCall, sendText, setDraft, setMuted, setTyping, takeBarFocus, useCall } from "./call";
import { PendingAnswer } from "./PendingAnswer";
import { langOf, VOICE_TEXT } from "./text";

type Layer = "main" | "settings" | "sheet";
// A native modal dialog is above Settings (a fixed overlay), which is above the main area; among dialogs the newest is on top.
const RANK: Record<Layer, number> = { main: 0, settings: 1, sheet: 2 };
let slots: { id: string; rank: number; seq: number }[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const topSlot = () => slots.reduce<(typeof slots)[number] | null>((top, s) => (!top || s.rank > top.rank || (s.rank === top.rank && s.seq > top.seq) ? s : top), null)?.id ?? null;

export function VoiceSlot({ layer, active = true }: { layer: Layer; active?: boolean }) {
  const id = useId();
  useEffect(() => {
    if (!active) return;
    slots = [...slots, { id, rank: RANK[layer], seq: ++seq }];
    emit();
    return () => {
      slots = slots.filter((s) => s.id !== id);
      emit();
    };
  }, [active, id, layer]);
  const top = useSyncExternalStore(subscribe, topSlot, () => null);
  const call = useCall();
  return active && top === id && call.phase !== "idle" ? <VoiceBar /> : null;
}

export function VoiceBar() {
  const { phase, state, muted, line, announced, typing, draft, pending } = useCall();
  const connecting = phase === "connecting";
  const language = useVoiceLanguage();
  const t = VOICE_TEXT[language];
  const input = useRef<HTMLInputElement>(null);
  const bar = useRef<HTMLElement>(null);
  const typeButton = useRef<HTMLButtonElement>(null);
  // Talk's button leaves the screen with the composer: the focus comes to the bar, not to the page. (Chromium still reports the hidden button as focused here.)
  useEffect(() => {
    if (!takeBarFocus()) return;
    const at = document.activeElement;
    const typingElsewhere = at?.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])') && !at.closest("[hidden]");
    if (!typingElsewhere) bar.current?.focus();
  }, []);
  useEffect(() => {
    if (typing) input.current?.focus();
  }, [typing]);
  // the live region starts empty and is filled after it exists, so that a screen reader hears the first line too
  const [said, setSaid] = useState("");
  useEffect(() => setSaid(announced), [announced]);
  const closeType = () => {
    setTyping(false);
    typeButton.current?.focus();
  };
  const why = connecting ? t.connecting : undefined;
  return (
    <section ref={bar} tabIndex={-1} className="voice-bar" aria-label={t.barLabel} lang={langOf(language)} data-state={connecting ? "connecting" : state} data-testid="voice-bar">
      {pending && <PendingAnswer held={pending} t={t} />}
      <p className="voice-bar-state">{connecting ? t.connecting : muted ? t.muted(t.states[state]) : t.states[state]}</p>
      <p className="voice-bar-line">{line}</p>
      <span className="sr-only" aria-live="polite">
        {said}
      </span>
      <div className="voice-bar-actions">
        <button type="button" className="voice-bar-btn" aria-pressed={muted} disabled={connecting} title={why} onClick={() => setMuted(!muted)}>
          {t.mute}
        </button>
        <button ref={typeButton} type="button" className="voice-bar-btn" aria-expanded={typing} disabled={connecting} title={why} onClick={() => (typing ? closeType() : setTyping(true))}>
          {t.type}
        </button>
        <button type="button" className="voice-bar-btn voice-bar-end" onClick={() => endCall()}>
          {t.end}
        </button>
      </div>
      {typing && (
        <input
          ref={input}
          className="voice-bar-input"
          type="text"
          aria-label={t.inputLabel}
          data-esc-owned="" // Settings' own Esc leaves this one alone
          maxLength={TEXT_MAX}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              sendText();
            } else if (e.key === "Escape") {
              // (also keeps a dialog around the bar from closing)
              e.preventDefault();
              e.stopPropagation();
              closeType();
            }
          }}
        />
      )}
    </section>
  );
}
