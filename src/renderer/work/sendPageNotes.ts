// The send of a page's notes (HTML artifacts step 4, spec §4.D): the notes given and the typed words go as ONE message to whoever made the page. It knows nothing of who asks (the composer's Send button, or
// another caller). It keeps what protects a send: one at a time per page, the same message id for the same words sent again, and only the revisions that went are marked sent.

import type { ArtifactFeedbackSent, ArtifactFeedbackTarget, ArtifactRow } from "../../shared/workTypes";
import { FEEDBACK_MAX_CHARS } from "../../shared/pageChanges.mjs";
import { errText } from "../agents/agentsView";
import { mintMessageId } from "../sendRetry";
import { sendFailure, tellProject, tellSession } from "./instruct";
import { clearIfUnchanged, endSend, getSend, messageIdFor, startSend } from "./pageDraftStore";
import { flushNotes, getPageNotes, markOffered, markSent, savedRevs, setSentLine, type PageNote } from "./pageNotesStore";
import { notesBlock, wholeWords, type Spot } from "./pageNotesView";
import { feedbackMessage, sentLine } from "./pageView";
import { endHistory } from "./usePageTools";

export type SendPage = {
  /** The version on screen, and its number. */
  row: ArtifactRow;
  shown: number;
  /** The newest version: the message goes to its producer and says which version it is about. */
  latest: { id: string; version: number };
  lineage: string;
  target: ArtifactFeedbackTarget;
  spots: Spot[];
  /** The box's address: where a voice note's audio is read from. */
  audioBase: string | null;
  /** A mockup with the tools: a note on the whole page goes as the message's own words, not as an entry. */
  mockup?: boolean;
};

export type SendOutcome = { ok: true; line: string; /** how many notes went */ count: number } | { ok: false; message: string };

/** Sends `notes` and `text`. Null when a send of this page is already going out: nothing was done. */
export async function sendPageNotes(page: SendPage, bundled: readonly PageNote[], text: string): Promise<SendOutcome | null> {
  const { row, shown, latest, lineage, target } = page;
  if (getSend(lineage).pending) return null;
  startSend(lineage);
  // a note the box would not keep is not sent: it stays on screen with its reason
  const refusal = (n: PageNote) => n.refused ?? getPageNotes(lineage).find((x) => x.id === n.id)?.refused;
  let failure: string | null = null;
  try {
    // the box's revision of each, taken before the message goes: one changed after this stays a draft
    if (bundled.some((n) => !refusal(n)) && !(await flushNotes(lineage))) throw new Error("Your changes aren’t saved on the box yet.");
    // picked after the save, which is where the box may refuse one
    const notes = bundled.filter((n) => !refusal(n));
    if (!notes.length && !text.trim()) throw new Error(bundled.map(refusal).find(Boolean) ?? "There is nothing to send.");
    markOffered(lineage, notes);
    const revs = savedRevs(lineage);
    const audioUrl = (id: string) => `${page.audioBase ?? ""}/api/voice/${id}`;
    const whole = page.mockup ? notes.filter((n) => !n.anchor) : [];
    const entries = notes.filter((n) => !whole.includes(n));
    const block = entries.length ? notesBlock(entries, { shown, spots: page.spots, audioUrl }) : undefined;
    const words = [text.trim(), wholeWords(whole, audioUrl)].filter(Boolean).join("\n");
    const message = feedbackMessage({ title: row.title, shown, latest: latest.version, artifactId: row.id, text: words, notes: block });
    if (message.length > FEEDBACK_MAX_CHARS) throw new Error(`Too long by ${message.length - FEEDBACK_MAX_CHARS} characters.`);
    // one message id per text: the same words sent again after a failure are the same message
    const messageId = messageIdFor(lineage, message, mintMessageId);
    let sent: ArtifactFeedbackSent | null = null;
    if (target.to === "task") sent = await window.api.artifactsSendFeedback({ id: latest.id, text: message, messageId });
    else if (target.to === "project") await tellProject(row.project, message, messageId);
    else await tellSession(target.sessionId, message, messageId);
    // only the draft that was sent is cleared: words typed while it was in flight stay for the next one
    clearIfUnchanged(lineage, text);
    const line = sentLine(target, row.projectName, sent, notes.length);
    if (notes.length) {
      markSent(lineage, notes, latest.version, revs);
      setSentLine(lineage, { text: line, version: latest.version });
      endHistory(lineage);
    }
    return { ok: true, line, count: notes.length };
  } catch (e) {
    failure = `Couldn't send — ${target.to === "task" ? errText(e) : sendFailure(e)}`;
    return { ok: false, message: failure };
  } finally {
    endSend(lineage, failure);
  }
}
