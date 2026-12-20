// Opening a routine's report from where it is read (the Read of a Ready row, the report's notification): the report is a PAGE (the Schedules page with that run selected), and App owns pages. App says how to
// open one (`setRoutineReportOpener`); anything that names a report calls `openRoutineReport`. With nobody to open it that is an error, never silence.

export type RoutineReportRef = { routineId: string; runId: string };

let opener: ((ref: RoutineReportRef) => void) | null = null;

/** App's way of opening the page. Returns what removes it again. */
export function setRoutineReportOpener(open: (ref: RoutineReportRef) => void): () => void {
  opener = open;
  return () => {
    if (opener === open) opener = null;
  };
}

/** Is there a window to open it in? Asked before anything is changed for the sake of opening it. */
export const canOpenRoutineReport = (): boolean => opener != null;

/** Open the report page of this run. Throws when there is no window to open it in. */
export function openRoutineReport(ref: RoutineReportRef): void {
  if (!opener) throw new Error("The report can’t be opened from here.");
  opener(ref);
}

/** A row that is a routine's report, with the run to open (an older box doesn't name it: the row has no run page). */
export const routineReportOf = (row: { source: string; runId?: string; routineId?: string }): RoutineReportRef | null =>
  row.source === "routine" && row.runId && row.routineId ? { routineId: row.routineId, runId: row.runId } : null;
