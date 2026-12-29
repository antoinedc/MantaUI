// The answer or message a call is about to send (spec §6), above the bar: the project, the words, the 4 seconds and Don't send. The box times it and says what
// became of it; the bar's live region reads it out, so nothing here announces.

import { useRef } from "react";
import { Button } from "../Button";
import { dontSend, outcomeText, type HeldAnswer } from "./call";
import type { VoiceText } from "./text";

export function PendingAnswer({ held, t }: { held: HeldAnswer; t: VoiceText }) {
  const card = useRef<HTMLDivElement>(null);
  const stop = () => {
    // the button goes with the box's answer: the focus stays on the bar, not on the page
    card.current?.closest<HTMLElement>(".voice-bar")?.focus();
    dontSend();
  };
  return (
    <div ref={card} className="voice-pending" role="group" aria-label={held.kind === "message" ? t.messageLabel : t.answerLabel} data-testid="voice-pending">
      <div className="voice-pending-words">
        {held.title && <p className="voice-pending-project">{held.title}</p>}
        <p className="voice-pending-answer">{held.text}</p>
        <p className="voice-pending-state">{outcomeText(held, t)}</p>
      </div>
      {held.outcome === null && (
        <Button tone="default" onClick={stop}>
          {t.dontSend}
        </Button>
      )}
    </div>
  );
}
