// The host against the recording of a real engine: request by request, and through the server's own readers.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { serverReads } from "./serverReads.fixture.mjs";
import { recording, world } from "./world.fixture.mjs";

const { root, child, fail, directory, localPath } = recording;
const sessions = { asking: [root, child], over: [root, child, fail], permission: [recording.perm] };

/** Apart from ids and times: the project's id, a session's clock, and the folder (the machine's there, this box's here). */
function comparable(value) {
  return JSON.parse(JSON.stringify(value).replaceAll(directory, localPath), (key, v) => {
    if (key === "projectID") return "project";
    if (v && typeof v === "object" && v.permissions && v.time) return { ...v, time: Object.keys(v.time).sort() };
    return v;
  });
}
const userMessages = (items) => items.filter((i) => i.type === "user").sort((a, b) => a.id.localeCompare(b.id)).map(({ time, ...i }) => ({ ...i, time: Object.keys(time) }));

for (const moment of Object.keys(sessions)) {
  test(`${moment}: every read of a session answers as the engine did`, async () => {
    const { call } = world(moment);
    let compared = 0;
    for (const [request, engine] of Object.entries(recording.engine[moment])) {
      const [method, url] = request.split(" ");
      const id = /^\/api\/session(?:\/|\?parentID=)(ses_\w+)/.exec(url)?.[1];
      if (!sessions[moment].includes(id)) continue;
      const host = await call(method, url);
      assert.equal(host.status, engine.status, request);
      if (url.endsWith("/inbox")) assert.deepEqual(userMessages(host.body.data), userMessages(engine.body.data), request);
      else if (url.startsWith("/api/session?")) {
        assert.deepEqual(comparable(host.body.data), comparable(engine.body.data), request);
        assert.equal(host.body.cursor.next === null, engine.body.cursor.next === null, request);
      } else assert.deepEqual(comparable(host.body), comparable(engine.body), request);
      compared += 1;
    }
    assert.ok(compared >= sessions[moment].length * 8, `${compared} requests compared`);
  });
}

test("the recording has what the unit asks for: a subagent, a long output, a picture, a question, a failed turn", () => {
  const all = (moment, id) => recording.engine[moment][`GET /api/session/${id}/message?limit=200&order=asc`].body.data;
  const blocks = all("over", root).flatMap((m) => m.content ?? []);
  assert.ok(blocks.some((b) => b.name === "subagent") && blocks.some((b) => b.name === "question"));
  assert.ok(blocks.some((b) => b.state?.metadata?.truncated));
  assert.ok(all("over", root).some((m) => m.files?.[0]?.mime === "image/png"));
  assert.ok(all("over", fail).some((m) => m.type === "idle" && m.outcome === "failed"));
});

/** The host as an engine the server's own client can talk to. */
async function listen(t, host) {
  const server = createServer((req, res) => {
    req.url = `/engine${req.url}`;
    host.engine(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${server.address().port}`, password: "none" };
}

for (const [moment, message] of [["asking", "msg_first_record"], ["over", "msg_queued_picture"]]) {
  test(`${moment}: the server's readers give the same from the host as from the engine`, async (t) => {
    const { host } = world(moment);
    const got = await serverReads(await listen(t, host), sessions[moment], { message });
    const want = recording.server[moment];
    const shaped = (all) =>
      Object.fromEntries(
        Object.entries(all).map(([id, reads]) => {
          const { listInbox, readSession, readLastTurnEnd, ...rest } = reads;
          // `directory` of a read session is the folder; a turn's end is compared without its clock
          const end = readLastTurnEnd && { ...readLastTurnEnd, at: typeof readLastTurnEnd.at, succeededAt: typeof readLastTurnEnd.succeededAt };
          const session = { ...readSession, session: { ...readSession.session, directory: readSession.session.directory, permissions: readSession.session.permissions } };
          return [id, comparable({ ...rest, listInbox: userMessages(listInbox), readSession: session, readLastTurnEnd: end })];
        }),
      );
    assert.deepEqual(shaped(got), shaped(want));
  });
}

test("running commands, the box-wide lists and who is running answer as the engine did", async () => {
  const { host, call } = world("asking");
  const shell = `GET /api/shell?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
  const [command] = recording.engine.asking[shell].body.data;
  host.status({ convId: "conv-record", state: "busy", at: 1, running: [{ id: command.id, command: command.command, startedAt: command.time.started }] });

  const listed = (await call("GET", `/api/shell?location%5Bdirectory%5D=${encodeURIComponent(localPath)}`)).body;
  const { shell: _sh, file: _f, pid: _p, metadata, ...same } = command;
  assert.deepEqual(listed, { location: { directory: localPath }, data: [{ ...same, cwd: localPath, metadata: { sessionID: metadata.sessionID } }] });
  assert.deepEqual((await call("GET", "/api/session/active")).body, recording.engine.asking["GET /api/session/active"].body);
  assert.deepEqual((await call("GET", "/_remote/sessions")).body, {
    sessions: [
      { id: root, parentID: null, running: true, closed: false },
      { id: child, parentID: root, running: false, closed: false },
    ],
  });
  const pending = (await call("GET", "/_remote/pending")).body;
  assert.deepEqual(pending, { questions: recording.engine.asking[`GET /api/session/${root}/form`].body.data, permissions: [], commands: listed.data });
  assert.deepEqual((await world("permission").call("GET", "/_remote/pending")).body.permissions, recording.engine.permission[`GET /api/session/${recording.perm}/permission`].body.data);
});
