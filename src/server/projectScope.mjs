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
