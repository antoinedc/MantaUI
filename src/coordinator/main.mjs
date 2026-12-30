// The coordinator's own process (a child of the server, only when workers are on): core, store, worker endpoint, bundles and tools.
// It reads none of Manta's files: everything comes in one JSON line on standard input, the port goes out on standard output, logs go to
// standard error, and it ends when standard input does (the server is gone).
//
// `plugin`: a module path; its `createPlugin({ core, store, gateway, events, config })` is where the machines (unit D) join: any of
// submitted(key, login), result(row) → { note }, remove(key), settings(s), login(l), worker(name, workerId). The session answers (unit E,
// `/engine/*`) are loaded beside it, unless it has an engine route of its own.
import { COMMAND_FOLDERS, withNotTaken } from "./workers/commands.mjs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createCoordinatorCore } from "../shared/workerProtocol/coordinatorCore.mjs";
import { createSqliteStore } from "./store/sqliteStore.mjs";
import { GATEWAY_LIMITS, createWorkerGateway } from "./workers/gateway.mjs";
import { createEngineLogs } from "./workers/engineLogs.mjs";
import { createBundles } from "./workers/bundles.mjs";
import { createToolHost } from "./workers/tools.mjs";
import { createRemoteHost } from "./sessions/remoteHost.mjs";
import { createLinkServer, forFolder } from "./link/serve.mjs";
import { createMachineValues } from "./workers/publicText.mjs";
import { createSkills } from "./workers/skills.mjs";
import { FILE_HEADER, SESSIONS_HEADER } from "./link/common.mjs";
import { createRunFiles } from "./workers/files.mjs";
import { removeLeftovers } from "./machines/ownServer.mjs";

const log = (level, msg) => process.stderr.write(`${level} ${msg}\n`);
const die = (e) => {
  log("error", e?.stack ?? String(e));
  process.exit(1);
};

export async function run(config) {
  const { secret, api, toolToken, dbPath, logDir, tmpDir, filesDir, accept, desired, kinds = ["freestyle-task", "byo", "local"], limits } = config;
  await removeLeftovers(log); // before any preparation can start
  const store = createSqliteStore(dbPath);
  let core, gateway, sessions;
  let plugin = {};
  const machine = createMachineValues({ log });
  const skills = config.machines?.home ? createSkills({ home: config.machines.home, secretValues: machine.values, ready: machine.ready, log }) : null;
  // which personal command folders the box's own PATH has (this process has the server's)
  const own = (process.env.PATH ?? "").split(":");
  const pathFirst = config.machines?.home ? COMMAND_FOLDERS.filter((folder) => own.includes(join(config.machines.home, folder))) : null;
  const link = createLinkServer({ secret, store, core: () => core, gateway: () => gateway, plugin: () => plugin, skills, pathFirst, log });

  const files = createRunFiles(filesDir ? { dir: filesDir } : {});
  const tools = createToolHost({
    store,
    files,
    forward: async ({ method, path, payload, signal, file, sessions }) => {
      const r = await fetch(`${api}${path}`, { method, signal, headers: { authorization: `Bearer ${toolToken}`, ...(payload ? { "content-type": "application/json" } : {}), ...(file ? { [FILE_HEADER]: encodeURIComponent(file) } : {}), ...(sessions ? { [SESSIONS_HEADER]: sessions.join(",") } : {}) }, body: payload && JSON.stringify(payload) });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
  });
  const timers = new Map();
  const clearTimer = (k) => (clearTimeout(timers.get(k)), timers.delete(k));
  core = createCoordinatorCore({
    store,
    accept,
    desired,
    kinds,
    log,
    transmit: (w, f) => gateway.transmit(w, f),
    close: (w, code, reason) => gateway.close(w, code, reason),
    setTimer: (k, ms, fn) => (clearTimer(k), timers.set(k, setTimeout(() => (timers.delete(k), fn()), ms))),
    clearTimer,
    host: {
      // a worker made for one task gets only that task's machine runs; one that was not, only runs in a folder beside the server
      pick: (workerId) => {
        const { jobId } = store.getWorker(workerId) ?? {};
        return store.liveRuns().filter((r) => r.run.status === "queued" && (jobId ? r.run.jobId === jobId && !forFolder(r.params) : forFolder(r.params))).map((r) => r.key);
      },
      callTool: (c) => tools.callTool(c),
      onResult: async (r) => {
        // the machines pause first: a kept machine's note goes with the result
        const { note, keptUntil, retry, also } = (forFolder(store.getRun(r.key)?.params) ? null : await plugin.result?.(r)) ?? {};
        const notSent = withNotTaken(store.getRun(r.key)?.notSent, store.getRun(r.key)?.notTaken);
        await link.result({ ...r, ...(note ? { note } : {}), ...(keptUntil ? { keptUntil } : {}), ...(retry ? { retry } : {}), ...(also ? { also } : {}), ...(notSent ? { notSent } : {}) });
        const convId = store.getRun(r.key)?.convId;
        const ids = convId ? core.waitingMessages(convId) : [];
        if (ids.length && !forFolder(store.getRun(r.key)?.params)) link.emit("waiting", { key: r.key, convId, messageIds: ids });
      },
      onRun: (key, status) => (link.emit("run", { key, status }), sessions.run(key)),
      onProgress: (key, progress) => link.emit("progress", { key, progress }),
      onHealth: (key, health) => link.emit("health", { key, health }),
      onEvent: (event) => folderConv(store.getConv(event.convId)) || link.emit("conv", { kind: "event", event }),
      onStatus: (status) => folderConv(store.getConv(status.convId)) || link.emit("conv", { kind: "status", status: sessions.status(status) }),
      onPart: (part) => folderConv(store.getConv(part.convId)) || link.emit("conv", { kind: "part", convId: part.convId, messageId: part.messageId }),
      onChild: (child) => folderConv(store.getConv(child.convId)) || (link.emit("conv", { kind: "child", child }), sessions.child(child)),
      onAsk: (ask) => folderConv(store.getConv(ask.convId)) || link.emit("question", { ask }),
      onWorker: (name, workerId) => (store.getWorker(workerId)?.link.kind === "local" || plugin.worker?.(name, workerId), sessions.worker(name, workerId)),
    },
  });
  // the server hears a folder run's conversation from its own OpenCode: here it is stored, never answered for or passed on
  const folderConv = (row) => Boolean(row?.runKey) && Boolean(store.runBrief(row.runKey)?.folder);
  const elsewhere = {
    ...store,
    convs: () => store.convs().filter((c) => !folderConv(c)),
    getConv: (id) => {
      const row = store.getConv(id);
      return folderConv(row) ? null : row;
    },
  };
  const repoDir = (row) => row.params.workdir?.localPath;
  gateway = createWorkerGateway({
    files,
    core,
    store,
    log,
    ...(limits ? { limits: { ...GATEWAY_LIMITS, ...limits } } : {}),
    host: { repoDir, fetchForge: link.fetchForge, boxSession: link.boxSession, secrets: link.runSecrets, ...(skills ? { skills: skills.bundle } : {}), enrolled: (workerId) => store.getWorker(workerId)?.link.kind === "local" || plugin.worker?.("enrolled", workerId), fatal: die },
    bundles: createBundles({ store, repoDir, fetchForge: link.fetchForge, log, ...(tmpDir ? { tmpRoot: () => tmpDir } : {}) }),
    logs: createEngineLogs({ store, log, ...(logDir ? { dir: () => logDir } : {}) }),
  });
  if (config.plugin) plugin = await (await import(pathToFileURL(config.plugin).href)).createPlugin({ core, store: elsewhere, gateway, events: link, config, skills, machine });
  sessions = createRemoteHost({ store: elsewhere, core, events: link, log });
  plugin = { engine: sessions.engine, ...plugin }; // the machines have no engine route; a plugin that has one stands in for the answers

  core.restore(); // before anything can reach the endpoint
  setInterval(() => (core.tick(), link.usage()), 1000);
  setInterval(() => void gateway.sweepLogs().catch((e) => log("warn", `log sweep: ${e.message}`)), 86_400_000).unref();
  setInterval(() => void files.sweep().catch((e) => log("warn", `file sweep: ${e.message}`)), 3_600_000).unref();
  await new Promise((resolve) => link.server.listen(0, "127.0.0.1", resolve));
  return link.server.address().port;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
  const input = createInterface({ input: process.stdin });
  input.once("line", (line) => {
    input.on("close", () => process.exit(0));
    run(JSON.parse(line)).then((port) => process.stdout.write(`${JSON.stringify({ port })}\n`), die);
  });
}
