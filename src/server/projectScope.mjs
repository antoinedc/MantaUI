// A project's chat, its tasks and its routines change that project only; Manta's own conversation (and any folder that is no project's) has full
// reach. The box refuses, whatever the model asks: there is no override. Which project a session works on is `agents.mjs` `projectScope`.

export const SCOPE_UNREADABLE = "Couldn't tell which project this chat works on, so nothing was changed. Try again";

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
