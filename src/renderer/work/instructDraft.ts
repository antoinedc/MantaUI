// What was typed in a project's instruct box, kept outside the component (UI build plan row 4): the box is drawn only while the Overview is, and leaving it (another tab, Home, another
// project) must not cost the person their text. The same record holds a send in flight and its outcome, so a send that fails after the page was left is not lost: the text stays here, and
// where nothing is on screen to say so, a toast does. The message id of a failed send is kept with its text: sending the same text again is the same message (`tellProject`).

import { useSyncExternalStore } from "react";
import { errText } from "../agents/agentsView";
import { mintMessageId } from "../sendRetry";
import { useStore } from "../store";
import { sendFailure, tellProject } from "./instruct";

export type InstructEntry = {
  text: string;
  busy: boolean;
  note: { ok: boolean; text: string } | null;
  /** The id of the attempt that failed, and the text it carried. */
  failedId: string | null;
  failedText: string | null;
};

const EMPTY: InstructEntry = { text: "", busy: false, note: null, failedId: null, failedText: null };
const entries = new Map<string, InstructEntry>();
const listeners = new Map<string, Set<() => void>>();

const read = (slug: string): InstructEntry => entries.get(slug) ?? EMPTY;
const write = (slug: string, patch: Partial<InstructEntry>): void => {
  entries.set(slug, { ...read(slug), ...patch });
  listeners.get(slug)?.forEach((l) => l());
};
const subscribe = (slug: string) => (l: () => void) => {
  const set = listeners.get(slug) ?? new Set();
  set.add(l);
  listeners.set(slug, set);
  return () => void set.delete(l);
};

/** The project's box: what is typed, whether a send is out, and how the last one ended. */
export const useInstruct = (slug: string): InstructEntry => useSyncExternalStore(subscribe(slug), () => read(slug), () => EMPTY);

/** The person typed (or cleared) the line. */
export const setInstructText = (slug: string, text: string): void => write(slug, { text, note: null });

/**
 * Send what is typed. Returns false when there was nothing to send. A send already out for the project sends nothing more. The text is cleared only once the box has taken it (and only if
 * nothing newer was typed meanwhile); a failure keeps it, says why in the box if it is on screen and in a toast if not.
 */
export async function sendInstruct(slug: string, name: string): Promise<boolean> {
  const cur = read(slug);
  const typed = cur.text.trim();
  if (!typed) return false;
  if (cur.busy) return true;
  const id = cur.failedText === typed && cur.failedId ? cur.failedId : mintMessageId();
  write(slug, { busy: true, note: null });
  try {
    await tellProject(slug, typed, id);
    write(slug, { busy: false, failedId: null, failedText: null, ...(read(slug).text.trim() === typed ? { text: "" } : {}), note: { ok: true, text: `Sent to Manta in the ${name} conversation.` } });
  } catch (e) {
    const text = `Couldn’t send: ${(sendFailure(e) || errText(e)).replace(/[.\s]+$/, "")}. Your message is kept.`;
    write(slug, { busy: false, failedId: id, failedText: typed, note: { ok: false, text } });
    // nobody is looking at the box (the page was left): say so where they are
    if (!listeners.get(slug)?.size) useStore.getState().pushAppToast({ tone: "error", message: `${text.replace(/^Couldn’t send:/, `Couldn’t send to ${name}:`)}` });
  }
  return true;
}

/** Test support: forget every box. */
export function resetInstructDrafts(): void {
  entries.clear();
  listeners.clear();
}
