// The project a captured question belongs to (a task's or a chat's: index.mjs wires both here).

/**
 * @typedef {{registryOpened(): Promise<void>, registry?: {identify(directory: string): Promise<{slug: string} | null>}}} Knowledge
 * @param {() => Knowledge | Promise<Knowledge>} knowledge  the knowledge engine, once it is built (index.mjs builds it after the question store)
 * @returns {(directory: string) => Promise<string | null>}  the registry slug of a folder
 */
export function createQuestionProjectOf(knowledge) {
  return async (directory) => {
    const engine = await knowledge();
    await engine.registryOpened(); // not ready(): the question's form isn't answered, so the agent stands still, until this returns
    return (await engine.registry?.identify(directory))?.slug ?? null;
  };
}
