// A Ready-for-you row's words and its one action (UI build plan row 8; round 7 §3, mockup `.arow`). Pure except `perform`, which is the action itself and calls the box.

import type { ArtifactRow } from "../../shared/workTypes";
import { saveToDownloads } from "../downloadFeedback";
import { nowMs } from "../clock";
import { errText } from "../agents/agentsView";

/** What the row's primary button says, from the box's `action`. */
export const ACTION_LABEL: Record<ArtifactRow["action"], string> = { copy: "Copy", open: "Open", download: "Download", read: "Read" };
export const KIND_LABEL: Record<ArtifactRow["kind"], string> = { text: "Text to paste", link: "Link", file: "File", report: "Report" };

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "numeric" });

/** "today at 9:58 AM" / "on 17/12 at 10:36 AM", in the system's own locale (round 7b). */
export function whenText(at: number, now: number): string {
  const same = new Date(at).toDateString() === new Date(now).toDateString();
  return `${same ? "today" : `on ${day.format(at)}`} at ${time.format(at)}`;
}

/** "Dev with Sonnet 5.5 today at 9:58 AM": who made it, on which model, when. */
export function artifactSub(row: Pick<ArtifactRow, "agent" | "agentName" | "createdAt">, model: string | null, now: number): string {
  const who = row.agentName || row.agent || "";
  return [who && model ? `${who} with ${model}` : who, whenText(row.createdAt, now)].filter(Boolean).join(" ");
}

/** What a finished action leaves: a line under the row (Copy), or the text of a report to read. */
export type Performed = { note: string } | { read: { title: string; body: string } };

const sentence = (e: unknown) => errText(e).replace(/[.\s]+$/, "");

/**
 * Do the row's action. Resolves when it SUCCEEDED, throws the sentence that says why not (the row stays as it was, still unread). Marking the row seen is the caller's
 * next step, only after this resolved. Read is the exception: the box marks it seen as it hands the report over (`artifacts:get {markSeen}`).
 */
export async function perform(row: ArtifactRow): Promise<Performed> {
  const api = window.api;
  switch (row.action) {
    case "copy": {
      const got = await api.artifactsGet({ id: row.id });
      if (got.availability !== "available" || typeof got.body !== "string") throw new Error("The text isn’t there any more.");
      if (!navigator.clipboard?.writeText) throw new Error("The clipboard isn’t available here.");
      await navigator.clipboard.writeText(got.body);
      return { note: "Copied to the clipboard." };
    }
    case "open": {
      if (!row.url) throw new Error("This link has no address.");
      if (row.expiresAt != null && row.expiresAt <= nowMs()) throw new Error("This link has expired.");
      await api.openExternal(row.url);
      return { note: "Opened in your browser." };
    }
    case "download": {
      const got = await api.artifactsGet({ id: row.id });
      if (got.availability !== "available") throw new Error(got.availability === "expired" ? "This file has expired." : "The file isn’t there any more.");
      if (!got.file?.sessionId || !got.file.name) throw new Error("The box didn’t say where this file is.");
      // `saveToDownloads` reports the saved file itself (and says it failed); the row only needs to know whether it worked
      if (!(await saveToDownloads(`~/.manta-outbox/${got.file.sessionId}/${got.file.name}`))) throw new Error("Couldn’t save the file. It’s still on the box: try again.");
      return { note: "" };
    }
    case "read": {
      const got = await api.artifactsGet({ id: row.id, markSeen: true });
      if (got.availability !== "available" || typeof got.body !== "string") throw new Error("The report isn’t there any more.");
      return { read: { title: got.row.title, body: got.body } };
    }
  }
}

/** The row's action, then (for all but Read) marking it seen. A failure of the second says so, since the first did happen. */
export async function actOn(row: ArtifactRow): Promise<Performed> {
  const done = await perform(row);
  if ("read" in done) return done;
  try {
    const r = await window.api.artifactsSeen({ id: row.id });
    if (!r.ok) throw new Error("the box didn’t take it");
  } catch (e) {
    throw new Error(`${done.note ? `${done.note.replace(/\.$/, "")}, but it` : "It worked, but it"} couldn’t be cleared from Ready: ${sentence(e)}`);
  }
  return done;
}
