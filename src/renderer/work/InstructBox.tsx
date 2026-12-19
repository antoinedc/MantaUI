// The instruct box (UI build plan row 4; round 9 §2, mockup `.bar`): one line at the bottom of the project page. What is typed goes to the project's conversation (`instruct.ts`);
// the box says that it was sent, or says why not and keeps the text. It is the Manta mark, the line and Send, and nothing else.

import { useRef, useState, type FormEvent } from "react";
import { Button } from "../Button";
import { errText } from "../agents/agentsView";
import { StatusLogo } from "./StatusLogo";
import { tellProject } from "./instruct";

export function InstructBox({ slug, name }: { slug: string; name: string }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const typed = text.trim();
    if (!typed) {
      input.current?.focus();
      return;
    }
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      await tellProject(slug, typed);
      setText("");
      setNote({ ok: true, text: `Sent to Manta in the ${name} conversation.` });
    } catch (err) {
      setNote({ ok: false, text: `Couldn’t send: ${errText(err).replace(/[.\s]+$/, "")}. Your message is kept.` });
    } finally {
      setBusy(false);
    }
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
        <input ref={input} value={text} onChange={(e) => setText(e.target.value)} placeholder={`Ask or tell Manta something about ${name}…`} aria-label={`Message to Manta about ${name}`} disabled={busy} />
        <Button tone="primary" type="submit" disabled={busy}>
          {busy ? "Sending…" : "Send"}
        </Button>
      </form>
    </div>
  );
}
