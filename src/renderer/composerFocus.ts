// "Put the cursor in this conversation's message box" — the one request the sidebar (⌘T on a workspace that has a conversation) makes of a chat panel that may
// ALREADY be the active one, where the panel's own focus-on-activation never fires. A panel for another session ignores it.

export const FOCUS_COMPOSER_EVENT = "manta-focus-composer";

export type FocusComposerDetail = { sessionId: string };

/**
 * What the message box holds after words are prefilled into it (`seedPrompt`: the Inbox's "Start a session", "Quote in new session", Team's Update): an empty box takes the words; a box with a
 * draft in it keeps the draft and gets the words on a new line after it, so nothing typed is lost. A box that already ends with these very words is left as it is, so the same prefill applied
 * twice (a repeated press, a development double-effect) never doubles them.
 */
export function withPrefill(draft: string, words: string): string {
  if (draft.trim() === "") return words;
  if (draft === words || draft.endsWith(`\n${words}`)) return draft;
  return `${draft}\n${words}`;
}
