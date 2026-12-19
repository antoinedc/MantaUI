// What was typed in a project's instruct box, kept outside the component (UI build plan row 4): the box is drawn only while the Overview is, and leaving it (another tab, Home, another
// project) must not cost the person their text. The same record holds a send in flight and its outcome, so a send that fails after the page was left is not lost: the text stays here, and
// where nothing is on screen to say so, a toast does. The message id of a failed send is kept with its text: sending the same text again is the same message (`tellProject`).
//
// A box is told by its `key`, which is the project's slug for the project's own box (the Overview's). Another box of the same project (a session's "Tell Manta about #210…", P5) has a key of
// its own, so its text and its failure are its own; what is sent still goes to the project's conversation.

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
export const useInstruct = (key: string): InstructEntry => useSyncExternalStore(subscribe(key), () => read(key), () => EMPTY);

/** The person typed (or cleared) the line. */
export const setInstructText = (slug: string, text: string): void => write(slug, { text, note: null });

export type InstructOptions = {
  /** The box's own key (default: the project's slug). */
  key?: string;
  /** What is sent, from what was typed ("Re #210: …"); the box keeps and clears the typed words. */
  frame?: (typed: string) => string;
  /** What the box says when the message has gone ("Sent to Manta in the Envie conversation."). */
  sent?: string;
};

/**
 * Send what is typed. Returns false when there was nothing to send. A send already out for the project sends nothing more. The text is cleared only once the box has taken it (and only if
 * nothing newer was typed meanwhile); a failure keeps it, says why in the box if it is on screen and in a toast if not.
 */
export async function sendInstruct(slug: string, name: string, opts: InstructOptions = {}): Promise<boolean> {
  const key = opts.key ?? slug;
  const cur = read(key);
  const typed = cur.text.trim();
  if (!typed) return false;
  if (cur.busy) return true;
  const id = cur.failedText === typed && cur.failedId ? cur.failedId : mintMessageId();
  write(key, { busy: true, note: null });
  try {
    await tellProject(slug, opts.frame ? opts.frame(typed) : typed, id);
    write(key, { busy: false, failedId: null, failedText: null, ...(read(key).text.trim() === typed ? { text: "" } : {}), note: { ok: true, text: opts.sent ?? `Sent to Manta in the ${name} conversation.` } });
  } catch (e) {
    const text = `Couldn’t send: ${(sendFailure(e) || errText(e)).replace(/[.\s]+$/, "")}. Your message is kept.`;
    write(key, { busy: false, failedId: id, failedText: typed, note: { ok: false, text } });
    // nobody is looking at the box (the page was left): say so where they are
    if (!listeners.get(key)?.size) useStore.getState().pushAppToast({ tone: "error", message: `${text.replace(/^Couldn’t send:/, `Couldn’t send to ${name}:`)}` });
  }
  return true;
}

/** Test support: forget every box. */
export function resetInstructDrafts(): void {
  entries.clear();
  listeners.clear();
}
