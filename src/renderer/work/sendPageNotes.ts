// The send of a page's notes (HTML artifacts step 4, spec §4.D): the notes given and the typed words go as ONE message to whoever made the page. It knows nothing of who asks (the composer's Send button, or
// another caller). It keeps what protects a send: one at a time per page, the same message id for the same words sent again, and only the revisions that went are marked sent.

import type { ArtifactFeedbackSent, ArtifactFeedbackTarget, ArtifactRow } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { mintMessageId } from "../sendRetry";
import { sendFailure, tellProject, tellSession } from "./instruct";
import { clearIfUnchanged, endSend, getSend, messageIdFor, startSend } from "./pageDraftStore";
import { markOffered, markSent, setSentLine, type PageNote } from "./pageNotesStore";
import { notesBlock, type Spot } from "./pageNotesView";
import { feedbackMessage, sentLine } from "./pageView";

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
};

export type SendOutcome = { ok: true; line: string } | { ok: false; message: string };

/** Sends `notes` and `text`. Null when a send of this page is already going out: nothing was done. */
export async function sendPageNotes(page: SendPage, notes: readonly PageNote[], text: string): Promise<SendOutcome | null> {
  const { row, shown, latest, lineage, target } = page;
  if (getSend(lineage).pending) return null;
  startSend(lineage);
  markOffered(lineage, notes);
  let failure: string | null = null;
  try {
    const block = notes.length ? notesBlock(notes, { shown, spots: page.spots, audioUrl: (id) => `${page.audioBase ?? ""}/api/voice/${id}` }) : undefined;
    const message = feedbackMessage({ title: row.title, shown, latest: latest.version, artifactId: row.id, text, notes: block });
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
      markSent(lineage, notes, latest.version);
      setSentLine(lineage, { text: line, version: latest.version });
    }
    return { ok: true, line };
  } catch (e) {
    failure = `Couldn't send — ${target.to === "task" ? errText(e) : sendFailure(e)}`;
    return { ok: false, message: failure };
  } finally {
    endSend(lineage, failure);
  }
}
