// An artifact's Context panel as words (UI build plan row 7; round 7 §3.4, mockup `openActx`). Pure: `artifacts:get` in, the sections the panel draws out. The box wrote the text once, from the
// artifact, its task, the request and the agent's report (`context` is its stored block); the client never asks a model. When nothing was written (the block is pending, or only the agent's
// own words could be kept) the panel says so and shows those words at once.

import type { ArtifactContextText, ArtifactGet, ContextSource, FallbackContextText } from "../../shared/workTypes";
import { whenText } from "./readyView";

export type ContextView = {
  /** "What it is and why it was made". */
  what: string | null;
  /** The request it answers: the quoted words, and the message they are in. */
  request: { quote: string; messageRef: string } | null;
  /** "What to do with it". */
  todo: string | null;
  /** "What waits on it". */
  waits: string | null;
  /** Nothing was written: the agent's own words (or null when there are none). Drawn under its own label. */
  own: string | null;
  /** "Written by Manta today at 9:58 AM from the task’s history and the request." */
  foot: string | null;
  /** The task moved on after it was written. */
  stale: boolean;
};

const SOURCE_WORDS: Record<string, string> = {
  artifact: "the artifact",
  "item-events": "the task’s history",
  "run-report": "the agent’s report",
  request: "the request",
  question: "the question",
  message: "your messages",
};
const OWN_MAX = 300;

/** "a, b and c": the box's source kinds in words, each once; a kind this client has no words for is left out. */
export function sourceWords(sources: ReadonlyArray<ContextSource>): string {
  const words = [...new Set(sources.map((s) => SOURCE_WORDS[s.kind]).filter((w): w is string => Boolean(w)))];
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? "");
}

const isWritten = (t: ArtifactContextText | FallbackContextText): t is ArtifactContextText => "what" in t;

/** The first lines of what the agent made, as its own words: the box's, else the row's preview, else the start of the body. */
function ownWords(got: ArtifactGet, fromBox: string | null | undefined): string | null {
  const text = (fromBox || got.row.preview || got.body || "").trim();
  if (!text) return null;
  return text.length > OWN_MAX ? `${text.slice(0, OWN_MAX).trimEnd()}…` : text;
}

export function contextView(got: ArtifactGet, now: number): ContextView {
  const block = got.context;
  if (block?.state === "written" && block.text && isWritten(block.text)) {
    const t = block.text;
    const via = sourceWords(block.sources);
    return {
      what: [t.what, t.why].filter(Boolean).join(" ") || null,
      request: t.request,
      todo: t.whatToDo || null,
      waits: t.nextWaits || null,
      own: null,
      foot: `Written by Manta${block.writtenAt != null ? ` ${whenText(block.writtenAt, now)}` : ""}${via ? ` from ${via}` : ""}.`,
      stale: block.stale,
    };
  }
  const fromBox = block?.text && !isWritten(block.text) ? block.text.agentOwn : null;
  return { what: null, request: null, todo: null, waits: null, own: ownWords(got, fromBox), foot: null, stale: false };
}
