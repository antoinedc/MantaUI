// The server's own readers (src/server/opencode.mjs) over sessions of one engine: the real one while recording, the coordinator in the
// parity test. Both sides of the comparison are made by this one function.
import * as server from "../../server/opencode.mjs";

/**
 * @param {{url:string, password:string}} engine
 * @param {string[]} sessionIds  the first one has the message `message`
 */
export async function serverReads(engine, sessionIds, { message }) {
  const password = process.env.MANTA_OPENCODE_PASSWORD;
  process.env.MANTA_OPENCODE_PASSWORD = engine.password;
  server._setApiBase(engine.url);
  try {
    const out = {};
    for (const [i, id] of sessionIds.entries()) {
      out[id] = {
        listMessages: await server.listMessages(id),
        view: await server.listMessages(id, { view: true, limit: 3 }),
        slim: await server.listMessages(id, { view: true, slim: true }),
        getMessage: i ? null : await server.getMessage(id, message),
        listRawTimeline: await server.listRawTimeline(id),
        readSession: await server.readSession(id),
        readLastTurnEnd: await server.readLastTurnEnd(id),
        listInbox: await server.listInbox(id),
      };
    }
    return JSON.parse(JSON.stringify(out));
  } finally {
    server._setApiBase(null);
    if (password === undefined) delete process.env.MANTA_OPENCODE_PASSWORD;
    else process.env.MANTA_OPENCODE_PASSWORD = password;
  }
}
