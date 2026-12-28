// What a line's conversation has that the main one doesn't (docs/screens/asks): its header, and the card at its end when the work stopped.
import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import type { AskState } from "../../shared/askTypes";
import { Button } from "../Button";
import { stateWords } from "./model";

export function LineHeader({ title, state, dropped, active, onBack }: { title: string; state: AskState; dropped?: boolean; active: boolean; onBack: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (active) heading.current?.focus({ preventScroll: true });
  }, [active]);
  return (
    <div className="asks-lh">
      <Button type="button" tone="default" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden />
        Back to Manta
      </Button>
      <h3 ref={heading} tabIndex={-1}>{title}</h3>
      <span className="asks-pill" data-state={dropped ? "dropped" : state}>{stateWords({ state, dropped })}</span>
    </div>
  );
}

/** "Run again" and "Drop" each send an ordinary message from the user into the line; its conversation does the rest. */
export function StoppedCard({ send, disabled }: { send: (text: string) => Promise<void>; disabled?: boolean }) {
  const [phase, setPhase] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const press = async (text: string) => {
    setPhase("sending");
    setError(null);
    try {
      await send(text);
      setPhase("sent");
    } catch (e) {
      setPhase("idle");
      setError(`Couldn't send the message: ${String((e as Error)?.message ?? e)}`);
    }
  };
  const off = disabled || phase !== "idle";
  return (
    <div className="asks-stopped">
      <b>It stopped here</b>
      <p>Run it again as it is, or write below what to do.</p>
      {error && <p className="asks-error" role="alert">{error}</p>}
      <div>
        <Button type="button" tone="default" disabled={off} onClick={() => void press("Run it again")}>Run again</Button>
        <Button type="button" tone="ghost" disabled={off} onClick={() => void press("Drop this one")}>Drop</Button>
      </div>
    </div>
  );
}
