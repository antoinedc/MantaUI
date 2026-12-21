// The note a person has typed under a page and not sent (HTML artifacts, review item 5). It belongs to the PAGE, not to the panel or to one version of it: a new version arriving, the version menu
// switching to another one, the panel's body remounting while it reads, or the panel being closed and opened again all keep it. It is kept per `lineage` (the box's name for one page across its versions), in memory
// for the session, and dropped when it is sent or emptied. Another page has another lineage and never sees it.

type Draft = { text: string; /** the message id the same words are sent under again after a failed send (never a second message) */ sending: { text: string; id: string } | null };

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** The store IS the note: every composer of the page (the one on screen, one that was just replaced) reads it from here, so what any of them does to it is what all of them show. */
export const subscribeDrafts = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const getDraft = (lineage: string): string => drafts.get(lineage)?.text ?? "";

export function setDraft(lineage: string, text: string): void {
  if (getDraft(lineage) === text) return;
  if (text === "") drafts.delete(lineage);
  else drafts.set(lineage, { text, sending: drafts.get(lineage)?.sending ?? null });
  emit();
}

/** The id this exact text is being sent under (made once, so a retry is the same message). */
export function messageIdFor(lineage: string, text: string, mint: () => string): string {
  const d = drafts.get(lineage) ?? { text: "", sending: null };
  if (d.sending?.text !== text) d.sending = { text, id: mint() };
  drafts.set(lineage, d);
  return d.sending.id;
}

/** Sent: the note is gone, unless words were typed while it was going out (those stay). */
export function clearIfUnchanged(lineage: string, sentDraft: string): void {
  if (drafts.get(lineage)?.text === sentDraft) drafts.delete(lineage);
  else {
    const d = drafts.get(lineage);
    if (d) d.sending = null;
  }
}

export const resetDraftsForTest = (): void => drafts.clear();
