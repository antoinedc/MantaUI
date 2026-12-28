// One limit on Settings → Servers: a number saved when the field is left or Enter is pressed (as the other settings save), which
// then says that it was saved, or why not.

import { useRef, useState } from "react";
import type { LimitKey } from "../../shared/limits.mjs";
import { LIMITS, limitError } from "../../shared/limits.mjs";
import { Field } from "../Field";
import { isUnknownChannelError } from "../chatUtils";

type Said = { phase: "saving" } | { phase: "saved" } | { phase: "failed"; why: string } | null;

/** `onSaved`: reads the list again, so the page shows what the box now has. */
export function LimitField({ id, name, label, value, onSaved }: { id: string; name: LimitKey; label: string; value: number; onSaved: () => Promise<void> }) {
  /** What the user typed and the box hasn't confirmed; null: the box's value is shown. */
  const [draft, setDraft] = useState<string | null>(null);
  const [said, setSaid] = useState<Said>(null);
  const sending = useRef<string | null>(null);
  const latest = useRef<string | null>(null);
  latest.current = draft;

  const commit = async () => {
    const text = latest.current;
    if (text === null || text === sending.current) return;
    if (text === String(value)) {
      setDraft(null);
      return setSaid(null);
    }
    const next = text.trim() === "" ? Number.NaN : Number(text);
    const invalid = limitError(name, next);
    if (invalid) return setSaid({ phase: "failed", why: invalid });
    sending.current = text;
    setSaid({ phase: "saving" });
    let outcome: Said;
    try {
      const res = await window.api.serversSetLimit(name, next);
      outcome = res.ok ? { phase: "saved" } : { phase: "failed", why: res.message };
    } catch (e) {
      console.warn("[servers] a limit was not saved:", e);
      const older = isUnknownChannelError(e instanceof Error ? e.message : String(e));
      outcome = { phase: "failed", why: older ? "Update your box to change this here." : "The box didn’t answer, so this may not be saved. Try again." };
    }
    if (outcome.phase === "saved") await onSaved();
    sending.current = null;
    // (typed on meanwhile: that is the next save, and nothing is said about this one)
    if (latest.current !== text) return;
    if (outcome.phase === "saved") setDraft(null);
    setSaid(outcome);
  };

  const failed = said?.phase === "failed";
  const statusId = `${id}-status`;
  return (
    <form
      className="wm-limit"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void commit();
      }}
    >
      <Field
        id={id}
        label={label}
        type="number"
        min={LIMITS[name].min}
        max={LIMITS[name].max}
        value={draft ?? String(value)}
        onChange={(e) => {
          setDraft(e.target.value);
          setSaid(null);
        }}
        onBlur={() => void commit()}
        invalid={failed}
        describedBy={statusId}
        footer={
          <p id={statusId} role="status" className={said ? `text-meta ${failed ? "text-danger" : said.phase === "saved" ? "text-ok" : "text-text-faint"}` : "sr-only"}>
            {said?.phase === "saving" ? "Saving…" : said?.phase === "saved" ? "Saved" : (said?.why ?? "")}
          </p>
        }
      />
    </form>
  );
}
