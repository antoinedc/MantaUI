// The Freestyle SDK behind a small interface, so everything else is tested with a fake. The API key is read from its file at
// call time, or asked of `key` when one is given. No error leaves here with the key, a secret of the request, or the SDK's error object (which may hold both).
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

const view = (v) => ({ id: v.id, slug: v.slug ?? "", metadata: v.metadata ?? {}, state: v.state, createdAt: Date.parse(v.createdAt), cpu: v.resources?.cpu, memoryGiB: v.resources ? v.resources.memory / 1024 : undefined, storageGiB: v.resources ? v.resources.storage / 1024 : undefined });
const PAGE = 100;
/** A big upload is many writes over minutes: it outlasts a short outage instead of starting over. */
const WRITE_WAITS_MS = [0, 5_000, 20_000, 60_000];

/** Every header value of the request's TLS rules, with and without its "Bearer " scheme. */
function secretsOf(args) {
  const rules = [...(args?.tls?.rules ?? []), ...(args?.transform ? [args] : [])];
  return rules.flatMap((r) => (r.transform ?? []).flatMap((t) => Object.values(t.headers ?? {}).flatMap((v) => [v, v.replace(/^\w+ /, "")])));
}

export function createFreestyleClient({ keyFile, key: given, load = () => import("freestyle"), writeWaitsMs = WRITE_WAITS_MS }) {
  let cached = null;
  async function fromFile() {
    const file = keyFile();
    let key = "";
    try {
      key = (await readFile(file, "utf8")).trim();
    } catch (e) {
      throw new Error(`the Freestyle API key file ${file} can't be read (${e.code})`);
    }
    if (!key) throw new Error(`the Freestyle API key file ${file} is empty`);
    return key;
  }
  async function sdk() {
    const key = await (given ?? fromFile)();
    if (cached?.key !== key) {
      const { Freestyle } = await load();
      // the SDK's own transport shares one HTTP/2 connection: during a big upload a third of the other calls on it are cut off
      cached = { key, api: new Freestyle({ apiKey: key, fetch: (input, init) => globalThis.fetch(input, init) }) };
    }
    return cached;
  }

  /** A connection that broke before an answer came is tried once more, unless `once`: what may not happen twice, or not after its caller gave up (a late change of a machine would undo what was settled since). `again`: how, if not the same call. `waitsMs`: more tries, each after its wait. */
  async function call(op, fn, opts = {}) {
    const { key, api } = await sdk();
    try {
      const waits = opts.once ? [] : (opts.waitsMs ?? [0]);
      for (let tries = 0; ; tries++) {
        try {
          return await (tries ? (opts.again ?? fn) : fn)(api);
        } catch (e) {
          if (e?.name !== "FreestyleTransportError" || tries === waits.length) throw e;
          if (waits[tries]) await sleep(waits[tries]);
        }
      }
    } catch (e) {
      if ("gone" in opts && e?.status === 404) return opts.gone;
      const text = [key, ...secretsOf(opts.args)].filter(Boolean).reduce((m, s) => m.replaceAll(s, "***"), String(e?.message ?? e));
      throw Object.assign(new Error(`freestyle ${op} failed: ${e?.status ?? ""} ${e?.code ?? e?.name ?? ""}: ${text.slice(0, 300)}`), { status: e?.status, code: e?.code, unanswered: e?.name === "FreestyleTransportError" });
    }
  }

  async function pages(read, field) {
    const out = [];
    for (let offset = 0; ; offset += PAGE) {
      const r = await read({ limit: PAGE, offset });
      out.push(...r[field]);
      if (r[field].length < PAGE) return { items: out, last: r };
    }
  }

  const create = async (f, spec) => view((await f.vms.create(spec)).data);
  // the machine may have been made without us hearing it: its slug is ours alone
  const createdOrCreate = async (f, spec) => {
    const made = await f.vms.get(spec.slug).catch((e) => {
      if (e?.status !== 404) throw e;
      return null;
    });
    return made ? view(made) : create(f, spec);
  };

  return {
    /** One read call: does the account answer this key? */
    check: () => call("check", (f) => f.vms.list({ limit: 1 })),
    createVm: (spec) => call("createVm", (f) => create(f, spec), { args: spec, again: (f) => createdOrCreate(f, spec) }),
    getVm: (id) => call("getVm", async (f) => view(await f.vms.get(id)), { gone: null }),
    listVms: () => call("listVms", async (f) => {
      const { items, last } = await pages((o) => f.vms.list(o), "vms");
      return { vms: items.map(view), busy: last.runningCount + last.startingCount + last.pausingCount };
    }),
    deleteVm: (id) => call("deleteVm", (f) => f.vms.delete(id), { gone: undefined }),
    pauseVm: (id) => call("pauseVm", (f) => f.vms.ref(id).pause(), { once: true }),
    startVm: (id) => call("startVm", (f) => f.vms.ref(id).start(), { once: true }),
    updateVm: (id, patch) => call("updateVm", (f) => f.vms.ref(id).update(patch), { once: true }),
    resizeVm: (id, size) => call("resizeVm", (f) => f.vms.ref(id).resize(size)),
    async exec(id, command, { stdin, timeoutMs = 60000 } = {}) {
      const r = await call("exec", (f) => f.vms.ref(id).exec({ command, linuxUser: "root", timeoutMs, ...(stdin ? { stdin: Buffer.from(stdin).toString("base64") } : {}) }), { once: true });
      // what a command read from stdin is secret: nothing it printed goes into the error
      if (r.statusCode !== 0) throw Object.assign(new Error(`freestyle exec failed with status ${r.statusCode}${stdin ? "" : `: ${`${r.stdout ?? ""}\n${r.stderr ?? ""}`.slice(-1500)}`}`), { exit: r.statusCode });
      return (r.stdout ?? "").trim();
    },
    writeFile: (id, path, bytes) => call("writeFile", (f) => f.vms.ref(id).fs.writeFile(path, bytes), { waitsMs: writeWaitsMs }),
    /** → the file as a stream; its reader sets the limit (200 MB, `bundles.mjs`). */
    readFile: (id, path) => call("readFile", async (f) => Readable.fromWeb(await f.vms.ref(id).fs.readFileStream(path)), { once: true }),
    listRules: (vmId) => call("listRules", async (f) => (await pages((o) => f.tls.rules.list({ vmId, ...o }), "rules")).items),
    updateRule: (ruleId, rule) => call("updateRule", (f) => f.tls.rules.update(ruleId, rule), { args: rule, once: true }),
    snapshotVm: (id, options) => call("snapshotVm", async (f) => ({ id: (await f.vms.ref(id).snapshot(options)).snapshotId }), { once: true }),
    listSnapshots: () => call("listSnapshots", async (f) => (await pages((o) => f.vms.snapshots.list(o), "snapshots")).items.map((s) => ({ id: s.id, slug: s.slug ?? "" }))),
    deleteSnapshot: (id) => call("deleteSnapshot", (f) => f.vms.snapshots.delete(id), { gone: undefined }),
  };
}
