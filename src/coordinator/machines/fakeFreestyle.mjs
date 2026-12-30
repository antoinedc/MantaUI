// Test double of client.mjs: machines, TLS rules and snapshots in memory, with the parts of Freestyle's behaviour the tests need
// (slugs are unique, inline rules die with their machine, secrets read back as "***"). `hooks[op]` runs before an operation and
// may throw; a string from `hooks.exec` is what the command printed, and a value from `hooks.readFile` what is read. Every call is kept in `calls`.
import { Readable } from "node:stream";

export function createFakeFreestyle({ now = Date.now } = {}) {
  const vms = new Map();
  const rules = new Map();
  const snapshots = new Map();
  const calls = [];
  const hooks = {};
  let n = 0;
  const notFound = () => Object.assign(new Error("not found"), { status: 404 });
  const view = (v) => ({ id: v.id, slug: v.slug, metadata: { ...v.metadata }, state: v.state, createdAt: v.createdAt, cpu: v.cpu, memoryGiB: v.memoryGiB, storageGiB: v.storageGiB });
  const find = (idOrSlug) => vms.get(idOrSlug) ?? [...vms.values()].find((v) => v.slug === idOrSlug);
  const need = (idOrSlug) => find(idOrSlug) ?? (() => { throw notFound(); })();
  const addRule = (rule, vmId) => {
    const id = `rule-${++n}`;
    rules.set(id, { ...structuredClone(rule), id, source: { ...rule.source, vmId } });
    return id;
  };

  const api = {
    async createVm(spec) {
      if (spec.slug && find(spec.slug)) throw Object.assign(new Error("slug taken"), { status: 409 });
      const snap = snapshots.get(spec.snapshotId);
      const vm = { id: `vm-${++n}`, slug: spec.slug ?? "", metadata: spec.metadata ?? {}, state: "running", createdAt: now(), cpu: snap?.cpu ?? 8, memoryGiB: snap?.memoryGiB ?? 16, storageGiB: 64, spec: structuredClone(spec), files: {}, execs: [], patches: [] };
      vms.set(vm.id, vm);
      for (const r of spec.tls?.rules ?? []) addRule(r, vm.id);
      return view(vm);
    },
    getVm: async (id) => (find(id) ? view(find(id)) : null),
    listVms: async () => ({ vms: [...vms.values()].map(view), busy: [...vms.values()].filter((v) => v.state === "running").length + api.others }),
    async deleteVm(id) {
      const vm = find(id);
      if (!vm) return;
      vms.delete(vm.id);
      for (const [rid, r] of rules) if (r.source.vmId === vm.id) rules.delete(rid);
    },
    async pauseVm(id) {
      if (need(id).state === "stopped") throw new Error("a stopped machine can't be paused");
      need(id).state = "paused";
    },
    startVm: async (id) => void (need(id).state = "running"),
    updateVm: async (id, patch) => void need(id).patches.push(patch),
    resizeVm: async (id, size) => void Object.assign(need(id), { cpu: size.cpu, memoryGiB: size.memory / 1024, storageGiB: size.storage / 1024 }),
    async exec(id, command, options = {}) {
      need(id).execs.push({ command, stdin: options.stdin });
      if (command.includes("systemctl poweroff")) need(id).state = "stopped";
      return "";
    },
    writeFile: async (id, path, bytes) => void (need(id).files[path] = Buffer.from(bytes)),
    async readFile(id, path) {
      const bytes = need(id).files[path];
      if (!bytes) throw notFound();
      return Readable.from([bytes]);
    },
    listRules: async (vmId) => [...rules.values()].filter((r) => r.source.vmId === vmId).map((r) => ({ ...r, transform: r.transform.map((t) => ({ headers: Object.fromEntries(Object.keys(t.headers).map((k) => [k, "***"])) })) })),
    async updateRule(id, rule) {
      if (!rules.has(id)) throw notFound();
      rules.set(id, { ...structuredClone(rule), id });
    },
    async snapshotVm(id, options) {
      const vm = need(id);
      const snap = { id: `sh-${++n}`, slug: options.slug, cpu: vm.cpu, memoryGiB: vm.memoryGiB, options };
      snapshots.set(snap.id, snap);
      return { id: snap.id };
    },
    listSnapshots: async () => [...snapshots.values()].map((s) => ({ id: s.id, slug: s.slug })),
    deleteSnapshot: async (id) => void snapshots.delete(id),
    /** Machines of other products on the same account. */
    others: 0,
  };

  const client = {};
  for (const [name, fn] of Object.entries(api)) {
    if (typeof fn !== "function") continue;
    client[name] = async (...args) => {
      calls.push([name, ...args]);
      const said = await hooks[name]?.(...args);
      const result = name === "readFile" && said ? said : await fn(...args);
      return (name === "exec" && typeof said === "string") || (name === "readFile" && said) ? said : result;
    };
  }
  return { client, api, vms, rules, snapshots, calls, hooks };
}
