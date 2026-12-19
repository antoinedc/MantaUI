// The instruct box (UI build plan row 4; round 9 §2, mockup `.bar`): one line at the bottom of the project page. What is typed goes to the project's conversation (`instruct.ts`); the box
// says that it was sent, or says why not and keeps the text. What is typed is kept per project outside this component (`instructDraft.ts`), so leaving the page does not lose it. It is the
// Manta mark, the line and Send, and nothing else.

import { useRef, type FormEvent } from "react";
import { Button } from "../Button";
import { StatusLogo } from "./StatusLogo";
import { sendInstruct, setInstructText, useInstruct } from "./instructDraft";

export function InstructBox({ slug, name }: { slug: string; name: string }) {
  const { text, busy, note } = useInstruct(slug);
  const input = useRef<HTMLInputElement>(null);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!(await sendInstruct(slug, name))) input.current?.focus();
  };

  return (
    <div className="wm-bar" data-testid="wm-instruct">
      {note && (
        <p className={`wm-ack${note.ok ? "" : " wm-ack-err"}`} role={note.ok ? "status" : "alert"}>
          {note.text}
        </p>
      )}
      <form onSubmit={(e) => void send(e)}>
        <StatusLogo state="you" still />
        <input ref={input} value={text} onChange={(e) => setInstructText(slug, e.target.value)} placeholder={`Ask or tell Manta something about ${name}…`} aria-label={`Message to Manta about ${name}`} disabled={busy} />
        <Button tone="primary" type="submit" disabled={busy}>
          {busy ? "Sending…" : "Send"}
        </Button>
      </form>
    </div>
  );
}
