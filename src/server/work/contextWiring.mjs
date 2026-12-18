// Composition of the context-text engine for the box (work modes W5a): the engine on the request store's connection, its model call over the
// box's budgeted runner, and the registry the callers of the engine (W5b) register their source readers in. index.mjs only supplies the box's
// own runner, scanner and bus.
import { createContextText } from "./contextText.mjs";
import { makeContextAsk } from "./contextAsk.mjs";

/**
 * Which reader gathers the sources of which key: `register("a:", fn)` for artifacts, `register("q:item:", fn)` for the tracker's questions, and so on.
 * The longest registered prefix wins; a key nobody registered for is "gone" (`null`), which the engine settles as the agent's own words.
 * A reader takes the context row and answers what `createContextText`'s `gather` documents.
 */
export function createGatherRegistry() {
  const readers = [];
  return {
    register(prefix, reader) {
      if (typeof prefix !== "string" || !prefix || typeof reader !== "function") throw new Error("register(prefix, reader): a prefix and a function");
      if (readers.some(([p]) => p === prefix)) throw new Error(`a context reader is already registered for ${prefix}`);
      readers.push([prefix, reader]);
      readers.sort((a, b) => b[0].length - a[0].length);
    },
    gather: async (row) => {
      const hit = readers.find(([p]) => row.key.startsWith(p));
      return hit ? hit[1](row) : null;
    },
  };
}

/**
 * @param {{ store: { trackerHandle(): object }, runner: Function, scanner: object, publish: (evt: object) => void, now?: () => number, extraAskDeps?: object }} deps
 *   `runner`: `createKnowledgeRunner(...)`; `scanner`: `createSecretScanner()`
 */
export function createContextWork({ store, runner, scanner, publish, now, extraAskDeps }) {
  const gatherers = createGatherRegistry();
  const text = createContextText({ handle: store.trackerHandle(), ask: makeContextAsk(runner, extraAskDeps), gather: gatherers.gather, scanner, publish, ...(now ? { now } : {}) });
  return { text, gatherers };
}
