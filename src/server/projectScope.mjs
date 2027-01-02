// A project's chat, its tasks and its routines change that project only; Manta's own conversation (and any folder that is no project's) has full
// reach. The box refuses, whatever the model asks: there is no override. Which project a session works on is `agents.mjs` `projectScope`:
// the one it STARTED in. Moving the session elsewhere gives it no other project.

export const SCOPE_UNREADABLE = "Couldn't tell which project this chat works on, so nothing was changed. Try again";

/** A chat whose folder isn't there any more: trying again never brings it back. */
export const SCOPE_FOLDER_GONE = "This chat's folder is gone, so nothing was changed. Tell the user in one line. They should start a new chat.";

/** A tool call that names no session: the box was updated and OpenCode still runs the tools from before. */
export const SCOPE_AFTER_UPDATE = "Manta was just updated, so nothing was changed. This works again once OpenCode has restarted";

/** A chat that started in project `own` and now sits in a folder that isn't `own`'s. */
export const movedRefusal = (own) =>
  `This chat started in ${own} and was moved out of it, so nothing was changed. Tell the user in one line. They can ask in Manta's own conversation or in a ${own} chat.`;

/** The one refusal. `own` / `other` are project names, `done` the tool's verb ("started", "filed", "changed" …). */
export const scopeRefusal = (own, other, done) =>
  `This chat works on ${own} only, so nothing was ${done} in ${other}. If something is broken there, tell the user in one line. If they want it changed, they can ask in Manta's own conversation or in a ${other} chat.`;

/**
 * The refusal of a `routine_*` tool call, or null. `id` names an existing routine (its folder is checked), `directory` the folder the call
 * puts one in. `refusalOf` is the agents engine's `routineScopeRefusal`. The app's own routine screens don't come this way.
 */
export async function routineToolRefusal({ routines, refusalOf, sessionID, id = null, directory = null, done }) {
  const current = id ? (await routines.list()).find((r) => r.id === id) : null;
  return refusalOf({ sessionID, existing: current?.directory ?? null, directory, done });
}

const MARK_READ_MAX = 50;
export const MARK_READ_BAD_IDS = `runIds must be a list of 1 to ${MARK_READ_MAX} run ids. There is no "all". Nothing was marked read`;

/**
 * The `routine_mark_read` tool: `{ ok:true, marked, alreadyRead, notEnded, notFound }` or `{ ok:false, error }` with nothing marked. Manta, in a
 * chat it leads, only (`agents.bindRoutineMarkRead`); a project's chat marks its own project's runs only, and one run outside it refuses the
 * whole call. An id with no run is only reported: there is nothing to mark.
 */
export async function routineMarkRead({ routines, agents, input }) {
  const refuse = (error) => ({ ok: false, error });
  const ids = input?.runIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MARK_READ_MAX || !ids.every((id) => typeof id === "string" && id.trim() && id !== "all")) return refuse(MARK_READ_BAD_IDS);
  const bound = await agents.bindRoutineMarkRead(input);
  if (bound.refused) return refuse(bound.refused);
  const scope = await agents.projectScope(input.sessionID);
  if (scope.kind === "unreadable") return refuse(scope.error);
  const runs = await routines.runStates([...new Set(ids)]);
  if (scope.kind === "project") {
    for (const run of runs.filter((r) => r.found)) {
      if (!run.directory) return refuse(`Couldn't tell which project run ${run.id} belongs to, so nothing was marked read`);
      const error = await agents.routineScopeRefusal({ sessionID: input.sessionID, existing: run.directory, done: "marked read" });
      if (error) return refuse(error);
    }
  }
  const idsWhere = (test) => runs.filter(test).map((r) => r.id);
  const marked = idsWhere((r) => r.found && r.ended && !r.read);
  if (marked.length > 0) await routines.markRead(marked);
  return {
    ok: true,
    marked,
    alreadyRead: idsWhere((r) => r.found && r.ended && r.read),
    notEnded: idsWhere((r) => r.found && !r.ended),
    notFound: idsWhere((r) => !r.found),
  };
}
