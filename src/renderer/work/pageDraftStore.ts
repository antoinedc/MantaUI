// The note a person has typed under a page and not sent (HTML artifacts, review item 5). It belongs to the PAGE, not to the panel or to one version of it: a new version arriving, the version menu
// switching to another one, the panel's body remounting while it reads, or the panel being closed and opened again all keep it. It is kept per `lineage` (the box's name for one page across its versions), in memory
// for the session, and dropped when it is sent or emptied. Another page has another lineage and never sees it.
// The send of it is the page's too: whether one is going out, and why the last one failed, so a composer drawn anew shows both and can't send the same words a second time.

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

/**
 * Sent: the note goes, but ONLY if it still is what was sent. Words typed while it was going out, in this composer or in another one of the same page (the version menu draws a new one), stay: a send that
 * completes late never erases what was written after it started. It is decided here, in the store, never by the composer that sent (which may be gone by then).
 */
export function clearIfUnchanged(lineage: string, sentDraft: string): void {
  const d = drafts.get(lineage);
  if (!d) return;
  if (d.text === sentDraft) {
    drafts.delete(lineage);
    emit();
  } else d.sending = null;
}

/** The page's send: one at a time. `error` says why the last one failed. */
type Send = { pending: boolean; error: string | null };
const IDLE: Send = { pending: false, error: null };
const sends = new Map<string, Send>();

export const getSend = (lineage: string): Send => sends.get(lineage) ?? IDLE;

/** A send is going out: known at once, to this composer and to any that replaces it. */
export function startSend(lineage: string): void {
  sends.set(lineage, { pending: true, error: null });
  emit();
}

/** The send is over; `error` is why it failed, or null. */
export function endSend(lineage: string, error: string | null): void {
  if (error === null) sends.delete(lineage);
  else sends.set(lineage, { pending: false, error });
  emit();
}

/** The failure line goes (the person is typing again); a send still going out is left alone. */
export function clearSendError(lineage: string): void {
  if (getSend(lineage).error !== null) endSend(lineage, null);
}

export const resetDraftsForTest = (): void => {
  drafts.clear();
  sends.clear();
  emit();
};
