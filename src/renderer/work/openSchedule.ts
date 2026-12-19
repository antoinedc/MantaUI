// Opening a schedule from outside its page (P8): a notification or a chat card names a run, and the new shell's page is the schedule it belongs to.

/** The id of the schedule a run belongs to. Throws why not (the run is gone, or the box can't say). */
export async function scheduleIdOfRun(runId: string): Promise<string> {
  const r = await window.api.routinesRunGet(runId);
  if (!r) throw new Error("That run no longer exists.");
  return r.run.routineId;
}
