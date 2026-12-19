// The instruct box (UI build plan row 4; round 9 §2, mockup `.bar`): one line at the bottom of the project page. What is typed goes to the project's conversation (`instruct.ts`); the box
// says that it was sent, or says why not and keeps the text. What is typed is kept per project outside this component (`instructDraft.ts`), so leaving the page does not lose it. It is the
// Manta mark, the line and Send, and nothing else.
//
// A session's view (P5) has the same box about one session: `about` gives it a draft of its own, its words, and how what is typed is framed ("Re #210: …"); it still goes to the project's
// conversation, never to the agent's session.

import { useRef, type FormEvent } from "react";
import { Button } from "../Button";
import { StatusLogo } from "./StatusLogo";
import { sendInstruct, setInstructText, useInstruct } from "./instructDraft";

/** The box (and the transport) can take a message for the project's conversation: otherwise the instruct box is not drawn. */
export const canTell = (): boolean => typeof window.api.agentsOpenProjectChat === "function" && typeof window.api.opencodePrompt === "function";

export type InstructAbout = { key: string; placeholder: string; label: string; frame: (typed: string) => string; sent?: string; hint?: string };

export function InstructBox({ slug, name, about }: { slug: string; name: string; about?: InstructAbout }) {
  const key = about?.key ?? slug;
  const { text, busy, note } = useInstruct(key);
  const input = useRef<HTMLInputElement>(null);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!(await sendInstruct(slug, name, about ? { key, frame: about.frame, sent: about.sent } : {}))) input.current?.focus();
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
        <input ref={input} value={text} onChange={(e) => setInstructText(key, e.target.value)} placeholder={about?.placeholder ?? `Ask or tell Manta something about ${name}…`} aria-label={about?.label ?? `Message to Manta about ${name}`} disabled={busy} />
        <Button tone="primary" type="submit" disabled={busy}>
          {busy ? "Sending…" : "Send"}
        </Button>
      </form>
      {about?.hint && <p className="wm-bar-hint">{about.hint}</p>}
    </div>
  );
}
