// Test fixture: `plugin.mjs` in the coordinator's process over the fake Freestyle. The account outlives the process (it is a file), as the
// real one does; `control.json` breaks or holds one of its operations, and every enrolment, stop and start of a machine is written to
// `machines.log` for the test, which plays the machines. The script a fetch runs on a machine runs here, as sent, with this computer's
// Git on the folder `sandbox/<vmId>`, which stands for that machine's project.
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { appendFileSync, createReadStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createFakeFreestyle } from "../machines/fakeFreestyle.mjs";
import { createPlugin as createRunsPlugin } from "./plugin.mjs";

const read = (file, otherwise) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return otherwise;
  }
};

export function createPlugin(deps) {
  const { dir } = deps.config;
  const account = join(dir, "account.json");
  const control = join(dir, "control.json");
  const note = (o) => appendFileSync(join(dir, "machines.log"), `${JSON.stringify(o)}\n`);
  const fake = createFakeFreestyle();
  const saved = read(account, { vms: [], snapshots: [], rules: [], made: 0, deleted: [], creates: [] });
  for (let i = 0; i < saved.made; i++) void fake.api.createVm({ slug: `spent-${i}` }); // the ids go on from where they were
  fake.vms.clear();
  for (const [key, map] of [["vms", fake.vms], ["snapshots", fake.snapshots], ["rules", fake.rules]]) for (const v of saved[key]) map.set(v.id, v);
  /** Replaced whole: the test reads it at any moment, and may kill this process at any moment. */
  const save = () => {
    writeFileSync(`${account}.tmp`, JSON.stringify({ ...saved, vms: [...fake.vms.values()], snapshots: [...fake.snapshots.values()], rules: [...fake.rules.values()] }));
    renameSync(`${account}.tmp`, account);
  };

  /** A file of a machine on its way; `hold: "stream"` stops it once the box has begun to read. */
  async function* sent(file) {
    if (read(control, {}).hold === "stream") note({ op: "held", name: "stream" });
    while (read(control, {}).hold === "stream") await new Promise((r) => setTimeout(r, 20));
    yield* createReadStream(file);
  }

  const client = {};
  for (const [name, op] of Object.entries(fake.client)) {
    client[name] = async (...args) => {
      for (;;) {
        const { hold, fail, gone = [] } = read(control, {});
        for (const id of gone) fake.vms.delete(id); // Freestyle lost it
        // a text, or what the account answers: { status, code }; `"*"` is every operation
        const failure = fail?.[name] ?? fail?.["*"];
        if (failure) throw typeof failure === "string" ? new Error(failure) : Object.assign(new Error("the account said no"), failure);
        if (hold !== name) break;
        note({ op: "held", name });
        while (read(control, {}).hold === name) await new Promise((r) => setTimeout(r, 20));
      }
      const made = name === "createVm";
      if (made || name === "snapshotVm") saved.made += 1; // both take the fake's next number
      const fetches = name === "exec" && /node \S+rescueSave\.mjs$/.test(args[1]);
      let value;
      if (name === "readFile") value = Readable.from(sent(join(dir, "uploads", args[0], basename(args[1]))));
      else value = await op(...args);
      if (fetches) {
        const at = join(dir, "uploads", args[0]);
        const input = JSON.parse(args[2].stdin);
        const folder = join(dir, "sandbox", args[0]);
        note({ op: "fetch", vmId: args[0] });
        value = execFileSync(process.execPath, [join(at, "rescueSave.mjs")], { input: JSON.stringify({ ...input, saver: join(at, "saveWork.mjs"), repo: folder, copy: `${folder}.git`, out: join(at, "kept.bundle") }), encoding: "utf8" }).trim();
      }
      // what an image's builder is sent lies in files (it can be 100 MB and more), and the newest image's in `image/`
      if (name === "writeFile") {
        const at = join(dir, "uploads", args[0]);
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, basename(args[1])), args[2]);
        delete fake.vms.get(args[0]).files[args[1]];
      }
      if (name === "snapshotVm") {
        rmSync(join(dir, "image"), { recursive: true, force: true });
        mkdirSync(join(dir, "uploads", args[0]), { recursive: true });
        renameSync(join(dir, "uploads", args[0]), join(dir, "image"));
        note({ op: "image", slug: args[1].slug });
      }
      if (name === "deleteSnapshot") note({ op: "image-deleted" });
      if (made) saved.creates.push(args[0].slug);
      save();
      if (fetches) return value;
      if (name === "exec" && args[2]?.stdin) note({ op: "enrol", vmId: args[0], ...JSON.parse(args[2].stdin) });
      else if (name === "exec" && /systemctl (start|stop) manta-worker/.test(args[1])) note({ op: /systemctl start/.test(args[1]) ? "start" : "stop", vmId: args[0] });
      else if (name === "deleteVm") note({ op: "delete", vmId: args[0] });
      return value;
    };
  }
  // with Manta's own copy of the key: the calls of the key `elsewhere` go to another account, which has none of these machines
  const clientFor = (key) => Object.fromEntries(Object.entries(client).map(([name, op]) => [name, async (...args) => {
    const now = key ? key() : readFileSync(deps.config.machines.keyFile, "utf8").trim();
    if (now !== read(control, {}).elsewhere) return op(...args);
    if (name === "listVms") return { vms: [], busy: 0 };
    if (name === "getVm") return null;
    throw Object.assign(new Error("not found"), { status: 404 });
  }]));
  const keys = deps.config.machines.usedKeyFile ? { clientFor } : { client };
  const plugin = createRunsPlugin({ ...deps, ...keys, log: (level, msg) => process.stderr.write(`${level} ${msg}\n`) });
  let asked = read(join(dir, "sweep"), 0);
  setInterval(() => {
    const n = read(join(dir, "sweep"), 0);
    if (n === asked) return;
    asked = n;
    plugin.machines.sweep().catch((e) => process.stderr.write(`warn sweep: ${e.message}\n`)).finally(() => note({ op: "swept" }));
  }, 20).unref();
  return plugin;
}
