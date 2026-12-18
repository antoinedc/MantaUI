// The tracker's hidden, internal conversation: one per project, the parent of every task the dispatcher starts.

/**
 * `ensureTrackerSession` for the tracker engine: the project's existing conversation when opencode still has it, a new one when
 * opencode says it is gone, and a refusal when the read can't tell. The refusal carries the reason the read gave (`readSession`'s
 * `unknown` state), so the log line says what happened (a reset, a timeout, a 5xx) and not only that something did.
 * @param {{ readSession: (id: string) => Promise<{ state: string, reason?: string }>, createSession: (args: object) => Promise<{ id?: string }>,
 *   folderOf: (project: string) => Promise<string>, markInternal: (metadata: object) => object }} deps
 */
export function makeEnsureTrackerSession({ readSession, createSession, folderOf, markInternal }) {
  return async (project, existing) => {
    if (existing) {
      const rs = await readSession(existing);
      if (rs?.state === "found") return existing;
      if (rs?.state !== "missing") throw new Error(`couldn't read the tracker conversation${rs?.reason ? ` (${rs.reason})` : ""}`);
    }
    const created = await createSession({ directory: await folderOf(project), title: "Tracker", metadata: markInternal({ manta: { tracker: project } }) });
    if (!created?.id) throw new Error("opencode created no tracker conversation");
    return created.id;
  };
}
