// The server's end of the link (src/server/ownServers.mjs): one root service that polls the box and runs only `manta-workspace`'s
// verbs. Outbound only. Exit statuses: 0, done for good (removed); 75, start me again (another release is current).
//
//   link.mjs           the service
//   link.mjs --check   one call to the box, to prove a new release can reach it
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { currentRelease, readLink } from "./release.mjs";

const WORKSPACE = join(dirname(fileURLToPath(import.meta.url)), "manta-workspace");
/** Longer than the box holds a poll. */
const POLL_MS = 40_000;
const RESTART = 75;
const PROBE_AGAIN_MS = 10 * 60_000;
const BEAT_MS = 20_000;

/** `manta-workspace <argv>` → its one line of JSON. */
function workspace(argv, stdin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKSPACE, ...argv], { env: { ...process.env, MANTA_FROM_LINK: "1" }, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stdin.on("error", () => {}); // a verb that reads nothing has ended already; its answer says how
    child.stdin.end(stdin ?? "");
    child.on("error", (e) => resolve({ ok: false, unrun: true, error: `manta-workspace could not be run (${e.code})` }));
    child.on("close", (status, signal) => {
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve({ ok: false, error: `manta-workspace ended without an answer (${signal ?? status})` });
      }
    });
  });
}

/** `link()` → link.json as it is now: a repair gives the server a new credential while this runs, and the old one then ends. */
export function createLink({ link, ws = workspace, release = currentRelease, fetchImpl = fetch, log = console.log, pause = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  let known = null;
  const current = () => {
    try {
      return (known = link());
    } catch (e) {
      if (!known) throw e;
      return known; // uninstalled: the last answers go out all the same
    }
  };
  const post = (name, body) => {
    const { url, credential } = current();
    return fetchImpl(`${url.replace(/\/+$/, "")}/worker/v1/server/${name}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Server ${credential}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(POLL_MS),
    });
  };
  const running = new Set();
  let exit = null;
  let uninstalled = false;

  async function command({ id, argv, stdin }) {
    const body = await ws(argv, stdin);
    // for a moment after an update this link's own programs are gone: the command is not answered, so the box sends it again, and
    // the new release's link takes it
    if (body.unrun) {
      log(`${argv[0]}: ${body.error}; starting again`);
      exit ??= RESTART;
      return void running.delete(id);
    }
    // said before the answer is sent: the box takes the access away as soon as it has it
    if (body.ok && argv[0] === "uninstall") uninstalled = true;
    // sent until the box has it; a removed server's box answers 410, and the poll handles that
    for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        const res = await post("result", { id, body });
        if (res.ok || res.status === 410 || res.status === 401) break;
        log(`the answer to ${argv[0]} was not taken (HTTP ${res.status})`);
      } catch (e) {
        log(`the answer to ${argv[0]} was not sent: ${e.cause?.code ?? e.message}`);
      }
      await pause(wait);
    }
    if (body.ok && argv[0] === "uninstall") exit = 0;
    else if (body.ok && argv[0] === "release") exit = RESTART;
    running.delete(id);
  }

  /** Stops every task and drops the logins. Nothing is deleted: that is the box's to ask, or the user's. */
  async function stopTasks() {
    const listed = await ws(["list"]);
    if (!listed.ok) return log(`the workspaces could not be listed: ${listed.error}`);
    for (const w of listed.workspaces.filter((x) => x.state === "running" || x.state === "made")) {
      const res = await ws(["rest", w.name, "--for-ms", String(7 * 86_400_000)]);
      if (!res.ok) log(`workspace ${w.name} was not stopped: ${res.error}`);
    }
  }

  let probedAt = 0;
  let probing = null;
  async function prove() {
    probedAt = now();
    const walls = await ws(["probe"]);
    if (!walls.ok) log(walls.error);
    return walls.ok;
  }

  async function report() {
    const readings = await ws(["readings"]);
    if (!readings.ok) log(`the readings failed: ${readings.error}`);
    // a check can fail for a passing reason (no network yet at start). Not waited for: the box keeps hearing from this server
    else if (readings.walls === false && !probing && now() - probedAt >= PROBE_AGAIN_MS) probing = prove().finally(() => (probing = null));
    return post("poll", { release: release(), readings: readings.ok ? readings : null, running: [...running] });
  }

  return {
    /** → the exit status. */
    async run() {
      // proven once per boot and release; a server whose wall is gone runs nothing
      if (!(await prove())) await stopTasks();
      let beat = 0;
      for (let wait = 1000; ; ) {
        // about to end: what runs is finished, and nothing more is asked for
        if (exit !== null) {
          if (!running.size) return exit;
          // an install can take ten minutes: the box keeps hearing from this server meanwhile
          if (Date.now() - beat > BEAT_MS) {
            beat = Date.now();
            report().catch((e) => log(`the box was not reached: ${e.cause?.code ?? e.message}`));
          }
          await pause(100);
          continue;
        }
        try {
          const res = await report();
          if (res.status === 410) {
            if (uninstalled) return 0;
            log("this server was removed in Manta: its tasks are stopped");
            await stopTasks();
            return 0;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          wait = 1000;
          for (const next of (await res.json()).commands) {
            if (running.has(next.id)) continue;
            running.add(next.id);
            command(next).catch((e) => (log(`${next.argv[0]}: ${e.message}`), running.delete(next.id)));
          }
        } catch (e) {
          log(`the box was not reached: ${e.cause?.code ?? e.message}`);
          await pause(wait);
          wait = Math.min(wait * 2, 30_000);
        }
      }
    },
    async check() {
      const res = await post("poll", { release: release(), check: true });
      if (!res.ok) throw new Error(`the box answered HTTP ${res.status}`);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const link = createLink({ link: () => readLink() });
  if (process.argv[2] === "--check") await link.check();
  else process.exit(await link.run());
}
