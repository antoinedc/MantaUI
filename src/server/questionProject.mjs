// The project a captured question belongs to (a task's or a chat's: index.mjs wires both here).

/**
 * @param {() => {ready(): Promise<void>, registry?: {identify(directory: string): Promise<{slug: string} | null>}}} knowledge
 *   the knowledge engine, read at call time (index.mjs builds it after the question store)
 * @returns {(directory: string) => Promise<string | null>}  the registry slug of a folder
 */
export function createQuestionProjectOf(knowledge) {
  return async (directory) => {
    const engine = knowledge();
    await engine.ready(); // a question can be picked up while the registry is still opening
    return (await engine.registry?.identify(directory))?.slug ?? null;
  };
}
