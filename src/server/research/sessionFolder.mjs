// sessionFolder.mjs — the outside-query check's "which folder is this session in" step (item #215).
//
// A session's folder never changes after it is created, so the answer is read from the cheapest place that has it:
// 1. this server's in-memory session→folder cache; 2. opencode's own database (read-only, one indexed row, no HTTP);
// 3. only then opencode's HTTP session read, which can sit behind the box's busy request queue for as long as the box is loaded.
// A session the DB has no row for is NOT "no folder" (it may have been created a moment ago): it falls through to opencode, whose 404
// alone means "no such session". If nothing can say, this throws and the check refuses (fails closed), as before.

/**
 * @param {object} deps
 * @param {(sessionID:string)=>string|null} deps.cached
 * @param {(sessionID:string, directory:string)=>void} deps.remember
 * @param {(sessionID:string)=>Promise<{state:"found",directory:string}|{state:"missing"}|{state:"unavailable"}>} deps.fromDb
 * @param {(sessionID:string)=>Promise<{state:"found",session:{directory?:string}}|{state:"missing"}|{state:"unknown"}>} deps.readSession
 * @returns {(sessionID:string)=>Promise<string|null>}
 */
export function createFolderOf({ cached, remember, fromDb, readSession }) {
  return async (sessionID) => {
    if (typeof sessionID !== "string" || !sessionID) return null;
    const hit = cached(sessionID);
    if (hit) return hit;
    const row = await fromDb(sessionID);
    if (row?.state === "found" && typeof row.directory === "string" && row.directory) {
      remember(sessionID, row.directory);
      return row.directory;
    }
    const rs = await readSession(sessionID);
    if (rs?.state === "missing") return null;
    if (rs?.state !== "found") throw new Error("session unreadable");
    const directory = typeof rs.session?.directory === "string" ? rs.session.directory : null;
    if (directory) remember(sessionID, directory);
    return directory;
  };
}
