// The one file this folder keeps: task machines, the spend ledger and the project snapshots. Written before the thing it describes
// is created, atomically and synchronously (a few KB). No credential, enrol code or login is ever put in it.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

const empty = () => ({ machines: {}, builds: {}, snapshots: {}, days: {} });

function read(file) {
  try {
    return { ...empty(), ...JSON.parse(readFileSync(file, "utf8")) };
  } catch (e) {
    // a file that is there but unreadable must stop us: going on with an empty one would delete every machine as unknown
    if (e.code !== "ENOENT") throw new Error(`can't read the machines file ${file}: ${e.message}`);
    return empty();
  }
}

function write(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function openState(file) {
  const data = read(file);
  const stem = file.replace(/\.json$/, "");
  const asideFile = (hash) => `${stem}.${hash}.json`;
  const save = () => write(file, data);
  return {
    data,
    save,
    /** Everything being billed now. */
    openRuns: () => [...Object.values(data.machines), ...Object.values(data.builds)].map((r) => r.billing).filter(Boolean),
    /** The files put aside for other accounts → [{ hash, data }], the hash of the key each was last used with. */
    aside() {
      if (!existsSync(dirname(file))) return [];
      const prefix = `${basename(stem)}.`;
      return readdirSync(dirname(file)).flatMap((name) => {
        const hash = name.startsWith(prefix) && /^([0-9a-f]{8})\.json$/.exec(name.slice(prefix.length))?.[1];
        return hash ? [{ hash, data: read(asideFile(hash)) }] : [];
      });
    },
    /**
     * Another account: what is here is put aside under `data.keyHash`, and the file of `from` (none: an empty one) comes back for the key
     * `keyHash`. Cut anywhere, doing it again ends the same. (`data`'s parts are changed in place: they are held elsewhere.)
     */
    switchTo(from, keyHash) {
      write(asideFile(data.keyHash), data);
      const next = from ? read(asideFile(from)) : empty();
      for (const part of Object.keys(empty())) {
        for (const id of Object.keys(data[part])) delete data[part][id];
        Object.assign(data[part], next[part]);
      }
      data.keyHash = keyHash;
      save();
      if (from) rmSync(asideFile(from));
    },
  };
}
