// A Ready-for-you row's words and its one action (UI build plan row 8; round 7 §3, mockup `.arow`). Pure except `perform`, which is the action itself and calls the box.

import type { ArtifactResearch, ArtifactRow } from "../../shared/workTypes";
import { formatBytes } from "../../shared/formatBytes.mjs";
import { saveToDownloads } from "../downloadFeedback";
import { nowMs } from "../clock";
import { errText } from "../agents/agentsView";
import { openArtifactPage } from "./pagePanelStore";
import { canOpenRoutineReport, openRoutineReport, routineReportOf, type RoutineReportRef } from "./routineReportStore";

/** What the row's primary button says, from the box's `action`. */
export const ACTION_LABEL: Record<ArtifactRow["action"], string> = { copy: "Copy", open: "Open", download: "Download", read: "Read" };
export const KIND_LABEL: Record<ArtifactRow["kind"], string> = { text: "Text to paste", link: "Link", file: "File", report: "Report", page: "Page" };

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

/**
 * What a row leads with, and its quieter second line. A routine's report (one that names its run: its title and Read both open that run's page) leads with the routine's name (the run's own date and time are in the row's meta line) and keeps the report's title as the
 * second line; every other row leads with its title and has none. A routine report row the box gave no name for (an older box, a routine it no longer has) leads with the report's title, as before.
 */
export function rowWords(row: Pick<ArtifactRow, "source" | "title" | "routineName" | "runId" | "routineId">): { lead: string; sub: string | null } {
  if (routineReportOf(row) && row.routineName && row.routineName !== row.title) return { lead: row.routineName, sub: row.title };
  return { lead: row.title, sub: null };
}

const NOUN: Record<ArtifactRow["kind"], string> = { text: "The text", link: "This link", file: "This file", report: "The report", page: "The page" };

/** A link or a file whose time is up: the sentence that says so, the same one its action would fail with. null for everything else (a text or report has no expiry). */
export function expiredNote(row: Pick<ArtifactRow, "kind" | "expiresAt">, now: number): string | null {
  if (row.expiresAt == null || row.expiresAt > now || (row.kind !== "link" && row.kind !== "file")) return null;
  return `${NOUN[row.kind]} has expired.`;
}

/** What `artifacts:get` says about whether the artifact can still be used, as a sentence; null when it can. */
export function availabilityNote(kind: ArtifactRow["kind"], availability: "available" | "expired" | "missing"): string | null {
  if (availability === "available") return null;
  return `${NOUN[kind]} ${availability === "expired" ? "has expired" : "isn’t there any more"}.`;
}

/** The size token of the Context panel's line ("48 KB"); "" when the box has none. */
export const sizeText = (size: number | undefined): string => (size ? formatBytes(size) : "");

/** What a finished action leaves: a line under the row (Copy), the text of a report to read, or a routine's report page that is open now (its run's page: the person is already there). */
export type Performed = { note: string } | { read: { title: string; body: string; research?: ArtifactResearch } } | { opened: RoutineReportRef };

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
      // a page opens in Manta (the page panel, expanded), never in a browser; the panel itself says when the page can't be shown
      if (row.kind === "page") {
        openArtifactPage(row);
        return { note: "" };
      }
      if (!row.url) throw new Error("This link has no address.");
      const gone = expiredNote(row, nowMs());
      if (gone) throw new Error(gone);
      await api.openExternal(row.url);
      return { note: "Opened in your browser." };
    }
    case "download": {
      const got = await api.artifactsGet({ id: row.id });
      if (got.availability !== "available") throw new Error(got.availability === "expired" ? "This file has expired." : "The file isn’t there any more.");
      if (!got.file?.path) throw new Error("The box didn’t say where this file is.");
      // the box names the path; `saveToDownloads` confirms a save with a toast, and leaves a failure to the row's own line (one message, not two)
      if (!(await saveToDownloads(got.file.path, { quietFailure: true }))) throw new Error("Couldn’t save the file. It’s still on the box: try again.");
      return { note: "" };
    }
    case "read": {
      // a routine's report is read on its own page (the run selected on the Schedules page): the box marks the row seen, and with it the run, then the page opens
      const report = routineReportOf(row);
      if (report) {
        if (!canOpenRoutineReport()) throw new Error("The report can’t be opened from here.");
        const seen = await api.artifactsSeen({ id: row.id });
        if (!seen.ok) throw new Error("The box didn’t mark the report as read, so it stays in Ready.");
        openRoutineReport(report);
        return { opened: report };
      }
      const got = await api.artifactsGet({ id: row.id, markSeen: true });
      if (got.availability !== "available" || typeof got.body !== "string") throw new Error("The report isn’t there any more.");
      return { read: { title: got.row.title, body: got.body, ...(got.research ? { research: got.research } : {}) } };
    }
  }
}

/** The row's action, then (for all but Read) marking it seen. A failure of the second says so, since the first did happen. */
export async function actOn(row: ArtifactRow): Promise<Performed> {
  const done = await perform(row);
  if ("read" in done || "opened" in done) return done;
  try {
    const r = await window.api.artifactsSeen({ id: row.id });
    if (!r.ok) throw new Error("the box didn’t take it");
  } catch (e) {
    throw new Error(`${done.note ? `${done.note.replace(/\.$/, "")}, but it` : "It worked, but it"} couldn’t be cleared from Ready: ${sentence(e)}`);
  }
  return done;
}
