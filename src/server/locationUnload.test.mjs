import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLatencyRecorder } from "./latencyStats.mjs";
import { createLocationUnloader, folderNamedBy, HOLD_MS, IDLE_MS, MAX_PER_PASS, PASS_MS } from "./locationUnload.mjs";

const HOME = "/home/u";

/** A box: opencode's loaded folders and what runs in them, on a clock the test moves. */
function box({ folders = ["/w/a"], deps = {} } = {}) {
  const b = {
    t: 1_000_000,
    loaded: folders.map((directory) => ({ directory })),
    active: new Map(), // session id → folder
    running: new Set(),
    asking: new Set(),
    unloads: [],
    logs: [],
    counts: createLatencyRecorder(),
  };
  b.unloader = createLocationUnloader({
    listLocations: async () => [...b.loaded],
    unload: async (ref) => {
      b.unloads.push(ref.directory);
      b.loaded = b.loaded.filter((r) => r.directory !== ref.directory);
    },
    defaultDirectory: async () => HOME,
    listActiveSessionIds: async () => [...b.active.keys()],
    sessionFolder: async (sid) => b.active.get(sid) ?? null,
    hasRunning: async (ref) => b.running.has(ref.directory),
    hasPendingAsk: async (ref) => b.asking.has(ref.directory),
    counts: b.counts,
    now: () => b.t,
    log: (line) => b.logs.push(line),
    ...deps,
  });
  b.pass = () => b.unloader.pass();
  /** A pass sees the folders, then nothing happens for `ms`, then another pass. */
  b.quietFor = async (ms) => {
    await b.pass();
    b.t += ms;
    await b.pass();
  };
  b.gauge = () => {
    const lines = [];
    b.counts.flush((l) => lines.push(l));
    return lines.join("\n");
  };
  return b;
}

test("a folder idle for 10 minutes is unloaded, not a minute earlier", async () => {
  const b = box();
  await b.quietFor(IDLE_MS - PASS_MS);
  assert.deepEqual(b.unloads, []);
  b.t += PASS_MS;
  await b.pass();
  assert.deepEqual(b.unloads, ["/w/a"]);
});

test("a folder with a turn in flight is kept", async () => {
  const b = box({ folders: ["/w/busy", "/w/idle"] });
  b.active.set("ses_1", "/w/busy");
  await b.quietFor(IDLE_MS);
  assert.deepEqual(b.unloads, ["/w/idle"]);
});

test("a folder with a running background command is kept", async () => {
  const b = box({ folders: ["/w/busy", "/w/idle"] });
  b.running.add("/w/busy");
  await b.quietFor(IDLE_MS);
  assert.deepEqual(b.unloads, ["/w/idle"]);
});

test("a folder with a pending question or approval is kept", async () => {
  const b = box({ folders: ["/w/busy", "/w/idle"] });
  b.asking.add("/w/busy");
  await b.quietFor(IDLE_MS);
  assert.deepEqual(b.unloads, ["/w/idle"]);
});

test("a failed active-list read unloads nothing, and the next pass tries again", async () => {
  let broken = true;
  const b = box({
    folders: ["/w/a", "/w/b"],
    deps: {
      listActiveSessionIds: async () => {
        if (broken) throw new Error("socket hang up");
        return [];
      },
    },
  });
  await b.quietFor(IDLE_MS);
  await b.pass();
  assert.deepEqual(b.unloads, []);
  assert.equal(b.logs.length, 1); // said once
  broken = false;
  await b.pass();
  assert.deepEqual(b.unloads, ["/w/a", "/w/b"]);
});

test("a failed read of any folder's commands or questions, or of a running session, unloads nothing at all", async () => {
  for (const name of ["hasRunning", "hasPendingAsk", "sessionFolder", "defaultDirectory"]) {
    const b = box({
      folders: ["/w/a", "/w/b"],
      deps: {
        [name]: async (arg) => {
          if (name === "hasRunning" || name === "hasPendingAsk") {
            if (arg.directory !== "/w/b") return false; // the first folder's read succeeds
          }
          throw new Error("read failed");
        },
      },
    });
    b.active.set("ses_elsewhere", "/w/c");
    await b.quietFor(IDLE_MS);
    assert.deepEqual(b.unloads, [], name);
  }
});

test("a turn that starts between the list and the unload keeps its folder", async () => {
  let reads = 0;
  const b = box({
    folders: ["/w/a", "/w/b"],
    // the first read sees nobody; a turn in /w/b has started by the second
    deps: { listActiveSessionIds: async () => (++reads === 1 ? [] : ["ses_new"]), sessionFolder: async () => "/w/b" },
  });
  await b.quietFor(IDLE_MS);
  assert.deepEqual(b.unloads, ["/w/a"]);
});

test("an event or a request that arrives during the pass keeps its folder", async () => {
  let b = null;
  b = box({
    folders: ["/w/a", "/w/b"],
    deps: {
      hasPendingAsk: async (ref) => {
        if (ref.directory === "/w/b") b.unloader.noteEvent({ type: "session.step.started", location: { directory: "/w/b" } });
        return false;
      },
    },
  });
  await b.quietFor(IDLE_MS);
  assert.deepEqual(b.unloads, ["/w/a"]);
});

test("events and requests restart the 10 minutes; a session's events without a folder count for its folder; our unload's own event does not", async () => {
  const b = box({ folders: ["/w/event", "/w/quiet", "/w/request", "/w/ses"], deps: { sessionDirectory: (sid) => (sid === "ses_1" ? "/w/ses" : null) } });
  await b.pass();
  b.t += IDLE_MS - PASS_MS;
  b.unloader.noteEvent({ type: "session.text.delta", location: { directory: "/w/event" } });
  b.unloader.noteEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  b.unloader.noteRequest({ url: "http://oc/api/command?location%5Bdirectory%5D=%2Fw%2Frequest" });
  b.unloader.noteEvent({ type: "location.shutdown", location: { directory: "/w/quiet" } });
  b.t += PASS_MS;
  await b.pass();
  assert.deepEqual(b.unloads, ["/w/quiet"]);
  b.t += IDLE_MS;
  await b.pass();
  assert.deepEqual(b.unloads.sort(), ["/w/event", "/w/quiet", "/w/request", "/w/ses"]);
});

test("opencode's model-list announcements, sent to every loaded folder every few minutes, don't count as use", async () => {
  const b = box({ folders: ["/w/a"] });
  await b.pass();
  for (let minute = 1; minute <= 10; minute++) {
    b.t += PASS_MS;
    if (minute % 5 === 0 || minute === 9) for (const type of ["provider.updated", "model.updated"]) b.unloader.noteEvent({ type, location: { directory: "/w/a" } });
    await b.pass();
  }
  assert.deepEqual(b.unloads, ["/w/a"]);
});

test("a folder loaded again within 10 minutes of our unload is left alone for an hour, and logged with its name", async () => {
  const b = box({ folders: ["/w/a"] });
  await b.quietFor(IDLE_MS);
  assert.deepEqual(b.unloads, ["/w/a"]);
  b.gauge();
  b.t += 3 * 60_000;
  b.loaded = [{ directory: "/w/a" }];
  await b.pass();
  assert.match(b.logs.join("\n"), /\/w\/a was loaded again/);
  assert.match(b.gauge(), /loaded=1 reloaded=1 unloaded=0/);
  b.t += HOLD_MS - PASS_MS;
  await b.pass();
  assert.deepEqual(b.unloads, ["/w/a"]); // still held
  b.t += PASS_MS; // the hour is over
  await b.pass();
  assert.deepEqual(b.unloads, ["/w/a", "/w/a"]);
});

test("a folder loaded again long after our unload is unloaded again as usual", async () => {
  const b = box({ folders: ["/w/a"] });
  await b.quietFor(IDLE_MS);
  b.t += 30 * 60_000;
  await b.pass();
  b.loaded = [{ directory: "/w/a" }];
  await b.quietFor(IDLE_MS);
  assert.deepEqual(b.unloads, ["/w/a", "/w/a"]);
  assert.deepEqual(b.logs, []);
});

test("an agent home folder loaded only by a read is unloaded by the same rule", async () => {
  const b = box({ folders: [HOME] });
  await b.pass();
  b.t += 5 * 60_000;
  b.loaded.push({ directory: "/home/u/.manta/agents/dev" }); // a read loaded it: no session ran, no event of its own
  await b.quietFor(IDLE_MS - PASS_MS);
  assert.deepEqual(b.unloads, []);
  b.t += PASS_MS;
  await b.pass();
  assert.deepEqual(b.unloads, ["/home/u/.manta/agents/dev"]); // and never the server's default folder
});

test("at most 10 a pass, the longest unused first", async () => {
  const folders = Array.from({ length: MAX_PER_PASS + 3 }, (_, i) => `/w/${i}`);
  const b = box({ folders });
  await b.pass();
  // /w/0 was used last, /w/12 longest ago
  for (let i = folders.length - 1; i >= 0; i--) {
    b.t += 1000;
    b.unloader.noteEvent({ type: "x", location: { directory: `/w/${i}` } });
  }
  b.t += IDLE_MS;
  await b.pass();
  assert.deepEqual(b.unloads, folders.slice(3).reverse());
  assert.match(b.gauge(), /loaded=13 reloaded=0 unloaded=10/);
  await b.pass();
  assert.equal(b.unloads.length, 13);
});

test("the folder is named to opencode by its own reference, workspace included", async () => {
  const refs = [];
  const b = box({ deps: { unload: async (ref) => void refs.push(ref) } });
  b.loaded = [{ directory: "/w/a", workspaceID: "wrk_1" }];
  await b.quietFor(IDLE_MS);
  assert.deepEqual(refs, [{ directory: "/w/a", workspaceID: "wrk_1" }]);
});

test("a missing or refused unload route is logged once and ends the poller; a server error does not", async () => {
  const fail = (status) => async () => {
    throw Object.assign(new Error(`opencode ${status}`), { status });
  };
  for (const route of ["listLocations", "unload"]) {
    const b = box({ deps: { [route]: fail(404) } });
    await b.quietFor(IDLE_MS);
    b.t += IDLE_MS;
    await b.pass();
    await b.pass();
    assert.equal(b.unloader.stopped(), true, route);
    assert.equal(b.logs.length, 1, route);
  }
  const b = box({ deps: { listLocations: fail(503) } });
  await b.pass();
  assert.equal(b.unloader.stopped(), false);
});

test("which of our requests name a folder", () => {
  const dir = (sid) => (sid === "ses_1" ? "/w/s" : null);
  const named = (url, method, body) => folderNamedBy({ url: `http://oc${url}`, method, body }, dir);
  assert.equal(named("/api/shell?location%5Bdirectory%5D=%2Fw%2Fa"), "/w/a");
  assert.equal(named("/api/session?directory=%2Fw%2Fb&limit=5"), "/w/b");
  assert.equal(named("/api/session", "POST", JSON.stringify({ location: { directory: "/w/c" } })), "/w/c");
  assert.equal(named("/api/session/ses_1/prompt", "POST", JSON.stringify({ text: "hi" })), "/w/s");
  // the two session reads that load the folder
  assert.equal(named("/api/session/ses_1/form"), "/w/s");
  assert.equal(named("/api/session/ses_1/permission"), "/w/s");
  // reads from the database load nothing
  assert.equal(named("/api/session/ses_1"), null);
  assert.equal(named("/api/session/ses_1/message?limit=5"), null);
  assert.equal(named("/api/session/ses_1/inbox"), null);
  assert.equal(named("/api/session/active"), null);
  assert.equal(named("/api/model"), null);
});

test("manta-server feeds it the events and its requests (not its own checks), and the pending-asks index reads no idle session", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(index, /locationUnloader\.noteEvent\(raw\)/);
  assert.match(index, /currentOcSourceLabel\(\) !== UNLOAD_SOURCE\) locationUnloader\.noteRequest/);
  assert.match(index, /startPoller\(\(\) => locationUnloader\.pass\(\), \{ intervalMs: PASS_MS, label: UNLOAD_SOURCE/);
  // reading an idle conversation's asks loads its folder again, every minute
  assert.match(index, /\n {2}sessionIds: \(\) => oc\.listActiveSessionIds\(\),\n/);
});
