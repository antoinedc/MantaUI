// "Put the cursor in this conversation's message box" — the one request the sidebar (⌘T on a workspace that has a conversation) makes of a chat panel that may
// ALREADY be the active one, where the panel's own focus-on-activation never fires. A panel for another session ignores it.

export const FOCUS_COMPOSER_EVENT = "manta-focus-composer";

export type FocusComposerDetail = { sessionId: string };
