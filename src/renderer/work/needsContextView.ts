// A decision's Context panel as words (UI build plan row 7, P4; backend spec §5.2; mockup `openCtx`). Pure: `needs:context` in, the sections the panel draws out. The box wrote the text once
// (what led here, the rule, the options and what each does, what happens if it waits); the client never asks a model. When nothing is written yet (`pending`) or only the agent's own words
// could be kept (`fallback`) the panel says so calmly and shows those words at once: the box's `agentOwn` when it has one, else the words the card already has.

import type { FallbackContextText, NeedsContext, QuestionContextText } from "../../shared/workTypes";
import { sourceWords } from "./artifactContextView";
import { whenText } from "./readyView";

export type NeedsContextView = {
  /** "What led here": dated lines. */
  ledHere: Array<{ at: string; text: string }>;
  /** "What the rule says". */
  rule: string | null;
  /** "The options": each as the box worded it. */
  options: Array<{ label: string; cost: string | null; effect: string; recommended: boolean }>;
  /** "If it waits". */
  ifItWaits: string | null;
  /** Nothing was written: the agent's own words, drawn under that label. */
  own: string | null;
  /** The calm line over the agent's own words: it is still being written, or could not be. Null when text is shown. */
  note: string | null;
  /** "Written by Manta today at 9:58 AM from the task’s history and the agent’s report." */
  foot: string | null;
  /** The task moved on after it was written. */
  stale: boolean;
};

const isWritten = (t: QuestionContextText | FallbackContextText): t is QuestionContextText => "options" in t;

export const PENDING_NOTE = "Manta hasn’t written this one up yet. It will appear here when it is.";
export const FALLBACK_NOTE = "Manta couldn’t write this one up. This is what the agent said.";

/** `own`: the card's own words for the decision, used where the box has none of the agent's. */
export function needsContextView(got: NeedsContext, own: string, now: number): NeedsContextView {
  if (got.state === "written" && got.text && isWritten(got.text)) {
    const t = got.text;
    const via = sourceWords(got.sources);
    return {
      ledHere: t.ledHere ?? [],
      rule: t.rule || null,
      options: (t.options ?? []).map((o) => ({ label: o.label, cost: o.cost || null, effect: o.effect, recommended: o.recommended })),
      ifItWaits: t.ifItWaits || null,
      own: null,
      note: null,
      foot: `Written by Manta${got.writtenAt != null ? ` ${whenText(got.writtenAt, now)}` : ""}${via ? ` from ${via}` : ""}.`,
      stale: got.stale,
    };
  }
  const fromBox = got.text && !isWritten(got.text) ? got.text.agentOwn : null;
  return {
    ledHere: [],
    rule: null,
    options: [],
    ifItWaits: null,
    own: (fromBox || own).trim() || null,
    note: got.state === "pending" ? PENDING_NOTE : FALLBACK_NOTE,
    foot: null,
    stale: false,
  };
}
