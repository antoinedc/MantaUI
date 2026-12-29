// One limit on Settings → Servers: a number saved when the field is left or Enter is pressed (as the other settings save), which
// then says that it was saved, or why not.

import { useRef, useState } from "react";
import type { LimitKey } from "../../shared/limits.mjs";
import { LIMITS, limitError } from "../../shared/limits.mjs";
import { Field } from "../Field";
import { isUnknownChannelError } from "../chatUtils";

type Said = { phase: "saving" } | { phase: "saved"; notInUse?: true } | { phase: "failed"; why: string } | null;

/** `onSaved`: reads the list again, so the page shows what the box now has. */
export function LimitField({ id, name, label, value, serverId, onSaved }: {
  id: string;
  name: LimitKey;
  label: string;
  /** `null`: the box doesn't know it now, and the field is empty. */
  value: number | null;
  /** Whose limit, for one of the user's own servers. */
  serverId?: string;
  onSaved: () => Promise<void>;
}) {
  /** What the user typed and the box hasn't confirmed; null: the box's value is shown. */
  const [draft, setDraft] = useState<string | null>(null);
  const [said, setSaid] = useState<Said>(null);
  /** The last value left or entered: what has to end up saved. */
  const committed = useRef("");
  const busy = useRef(false);
  const latest = useRef<string | null>(null);
  latest.current = draft;

  const send = async (next: number): Promise<Said> => {
    try {
      const res = await (serverId === undefined ? window.api.serversSetLimit(name, next) : window.api.serversSetLimit(name, next, serverId));
      if (!res.ok) return { phase: "failed", why: res.message };
      return { phase: "saved", notInUse: res.notInUse };
    } catch (e) {
      console.warn("[servers] a limit was not saved:", e);
      const older = isUnknownChannelError(e instanceof Error ? e.message : String(e));
      return { phase: "failed", why: older ? "Update your box to change this here." : "The box didn’t answer, so this may not be saved. Try again." };
    }
  };

  const commit = async () => {
    const text = latest.current;
    if (text === null) return;
    // (with a save on its way, the old value is a correction of it)
    if (!busy.current && text === String(value ?? "")) {
      setDraft(null);
      return setSaid(null);
    }
    const number = (t: string) => (t.trim() === "" ? Number.NaN : Number(t));
    const invalid = limitError(name, number(text));
    if (invalid) return setSaid({ phase: "failed", why: invalid });
    committed.current = text;
    setSaid({ phase: "saving" });
    if (busy.current) return; // the save on its way sends this one next
    busy.current = true;
    let sent: string;
    let outcome: Said;
    do {
      sent = committed.current;
      setSaid({ phase: "saving" });
      outcome = await send(number(sent));
      if (outcome?.phase === "saved") await onSaved();
    } while (committed.current !== sent);
    busy.current = false;
    // (typed on meanwhile and not yet left: nothing is said about the value before it)
    if (latest.current !== sent) return;
    if (outcome?.phase === "saved") setDraft(null);
    setSaid(outcome);
  };

  const failed = said?.phase === "failed";
  const notInUse = said?.phase === "saved" && !!said.notInUse;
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
        value={draft ?? String(value ?? "")}
        onChange={(e) => {
          setDraft(e.target.value);
          setSaid(null);
        }}
        onBlur={() => void commit()}
        invalid={failed}
        describedBy={statusId}
        footer={
          <p id={statusId} role="status" className={said ? `text-meta ${failed ? "text-danger" : notInUse ? "text-warn" : said.phase === "saved" ? "text-ok" : "text-text-faint"}` : "sr-only"}>
            {said?.phase === "saving" ? "Saving…" : said?.phase === "saved" ? (notInUse ? "Saved, but not in use yet. Your box applies it when it can." : "Saved") : (said?.why ?? "")}
          </p>
        }
      />
    </form>
  );
}
