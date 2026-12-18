// Composition of the artifact record for the box: the book on the request store's connection, the producer lookup, the recorder the file and
// page tools call, the one-time backfill and the retention pass. index.mjs only supplies the box's own readers.
import { rm } from "node:fs/promises";
import { statePath } from "../../shared/paths.mjs";
import { createArtifactBook } from "./artifactBook.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { createArtifactRecorder, turnFromMessage } from "./artifactRecorder.mjs";
import { backfillArtifacts } from "./artifactBackfill.mjs";

export const artifactBodyPath = (id) => statePath("artifacts", `${id}.md`);

/**
 * @param {{ store: { trackerHandle(): object }, getMessage: (sessionID: string, messageID: string) => Promise<object|null>,
 *   isUserAuthored: (messageID: string, o: {sessionID: string}) => boolean|Promise<boolean>, projectOfSession: (sessionID: string) => Promise<string|null>,
 *   publish: (evt: object) => void, listFiles: () => Promise<object[]>, loadPages: () => object[], pageUrl: (subdomain: string) => string|null,
 *   projectName?: (slug: string) => string }} deps
 */
export function createArtifactWork({ store, getMessage, isUserAuthored, projectOfSession, publish, listFiles, loadPages, pageUrl, projectName }) {
  const handle = store.trackerHandle();
  const book = createArtifactBook({ handle, publish, projectName, bodyPath: artifactBodyPath, removeBody: (id) => rm(artifactBodyPath(id), { force: true }) });
  const runs = createRunLookup({ handle });
  const recorder = createArtifactRecorder({
    book, runs, projectOfSession,
    turnOf: async ({ sessionID, messageID }) => turnFromMessage(await getMessage(sessionID, messageID), { sessionID, isUserAuthored }),
  });
  let backfilled = false; // once it has finished (or was done on an earlier boot) the poller costs nothing
  return {
    book, runs, recorder,
    async backfill() {
      if (backfilled) return { status: "already-done" };
      const out = await backfillArtifacts({ book, runs, listFiles, loadPages, pageUrl, projectOfSession });
      backfilled = out.status !== "deferred";
      return out;
    },
    prune: () => book.prune(),
  };
}
