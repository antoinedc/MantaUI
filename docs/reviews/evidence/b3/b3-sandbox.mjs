// Review-only experiment (owner review of B3): real OpenCode 2.0.30, plugins installed as on a box ($XDG_CONFIG_HOME/opencode/plugins/<name>/).
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureBinary } from "../scripts/opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../scripts/opencode-v2/sandbox.mjs";

const ROOT = process.cwd();
const OUT = join(ROOT, "out");
mkdirSync(OUT, { recursive: true });
const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
const N = Number(process.env.BOOTS ?? 15);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLines = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

async function run(label, pluginRoot, { heap = false, spyOnly = false } = {}) {
  const spyFile = join(OUT, `${label}-spy.jsonl`);
  const plugins = spyOnly ? [] : ["manta", "manta-claude-max", "manta-optimizer"].map((n) => join(pluginRoot, n));
  plugins.push({ src: join(ROOT, "scratch", "zz-spy.ts"), name: "zz-spy.ts" });
  const sb = await startSandbox({
    binary,
    plugins,
    dirs: Array.from({ length: N }, (_, i) => `d${i}`),
    env: { SPY_FILE: spyFile, SPY_HEAP: heap ? "1" : "0", MANTA_SERVER_URL: "http://127.0.0.1:9" },
    readyTimeoutMs: 120_000,
  });
  const call = async (method, path, body) => {
    const r = await fetch(`${sb.url}${path}`, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text();
    try { return JSON.parse(t); } catch { return { raw: t, status: r.status }; }
  };
  try {
    const dirs = Object.values(sb.dirs);
    const boots = heap ? dirs.slice(0, 1) : dirs;
    for (const d of boots) {
      const t0 = Date.now();
      const s = await call("POST", "/api/session", { location: { directory: d } });
      const p = await call("GET", `/api/plugin?location[directory]=${encodeURIComponent(d)}`);
      console.log(`[${label}] boot ${d.split("/").pop()} session=${s?.data?.id ?? JSON.stringify(s).slice(0, 120)} plugins=${(p?.data ?? []).map((x) => x.id ?? x).join(",")} ${Date.now() - t0}ms`);
    }
    if (heap) {
      for (let i = 0; i < 600 && !readLines(spyFile).some((l) => l.k === "heapdone"); i++) await sleep(1000);
    } else {
      // one more session in d0 to see which readers receive it
      await call("POST", "/api/session", { location: { directory: dirs[0] } });
      await sleep(3000);
    }
    const probe = readLines(join(sb.root, "home", ".manta", "plugin-loads.jsonl"));
    writeFileSync(join(OUT, `${label}-plugin-loads.jsonl`), probe.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const log = readFileSync(sb.logPath, "utf8");
    writeFileSync(join(OUT, `${label}-serve.log`), log);
    const spy = readLines(spyFile);
    console.log(`\n===== ${label} =====`);
    const byPlugin = {};
    for (const l of probe) (byPlugin[l.plugin] ??= []).push(l);
    for (const [p, ls] of Object.entries(byPlugin)) {
      console.log(`probe ${p}: lines=${ls.length} loadSeq=${ls.map((l) => l.loadSeq).join(",")} moduleGen=${[...new Set(ls.map((l) => l.moduleGen))].join(",")} exitListeners=${ls.map((l) => l.exitListeners).join(",")} heapLines=${ls.filter((l) => l.heap).length}`);
    }
    const sets = spy.filter((l) => l.k === "setup");
    console.log(`spy setups=${sets.length} gen=${[...new Set(sets.map((s) => s.gen))].join(",")} exitListeners=${sets.map((s) => s.exitListeners).join(",")} rssMB=${sets.map((s) => Math.round(s.rss / 1048576)).join(",")}`);
    const evs = spy.filter((l) => l.k === "ev");
    const cross = evs.filter((e) => e.evDir && e.reader && e.evDir !== e.reader);
    console.log(`spy events seen=${evs.length} cross-folder=${cross.length} distinct readers=${new Set(evs.map((e) => e.reader)).size} ended=${spy.filter((l) => l.k === "ended").length} errors=${spy.filter((l) => l.k === "stream_error").length}`);
    for (const h of spy.filter((l) => l.k === "heap")) console.log(`heapStats ${h.label}: ${h.ms} ms, objects=${h.objectCount}, heapSize=${Math.round(h.heapSize / 1048576)} MB, rss=${Math.round(h.rss / 1048576)} MB`);
    const errLines = log.split("\n").filter((l) => /plugin_load_probe_error|event_stream_close_error|Plugin entrypoint|PluginModule|loading plugin/.test(l));
    console.log(`serve.log lines of interest: ${errLines.length}`);
    for (const l of errLines.slice(0, 12)) console.log(`  ${l.slice(0, 300)}`);
  } finally {
    await sb.stop();
  }
}

await run("main", join(ROOT, "scratch-main-plugins", "docs", "opencode-plugins-v2"));
await run("branch", join(ROOT, "docs", "opencode-plugins-v2"));
if (process.env.HEAP !== "0") await run("heap", null, { heap: true, spyOnly: true });
