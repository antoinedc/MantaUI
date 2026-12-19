// A `#n` in the words of the new screens (the status sentence's "Next up: #53 …", an Earlier line's "Shipped #205 …", a decision's "#12 The item") is a button that opens that task's
// side panel (UI build plan row 5, mockup `.ref`). Only a `#` that starts a word with digits after it counts: "&#39;" and "abc#1" are text.

import { Fragment, type ReactNode } from "react";
import { openWorkItem } from "./taskPanelStore";

const REF = /(^|[^\w&])#(\d{1,9})\b/g;

/** Pure: the pieces of `text`, each either plain or a task number. */
export function splitRefs(text: string): Array<{ text: string } | { ref: number }> {
  const out: Array<{ text: string } | { ref: number }> = [];
  let last = 0;
  for (const m of text.matchAll(REF)) {
    const start = (m.index ?? 0) + m[1].length;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ ref: Number(m[2]) });
    last = start + 1 + m[2].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** `project`: whose task `#n` is (the box resolves a number only with it): without one the text is left as it is. */
export function TaskRefs({ text, project, disabled = false }: { text: string; project?: string | null; /** The place it is in is locked (a card being answered). */ disabled?: boolean }): ReactNode {
  if (!project) return text;
  return (
    <>
      {splitRefs(text).map((p, i) =>
        "ref" in p ? (
          <button key={i} type="button" className="wm-ref" disabled={disabled} onClick={() => openWorkItem({ item: p.ref, number: p.ref, project })}>
            #{p.ref}
          </button>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
}
