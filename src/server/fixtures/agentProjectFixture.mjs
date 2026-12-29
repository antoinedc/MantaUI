// The specialist-chat and lead-handoff cases share the same project world,
// but intentionally use different agent roots and delegate doubles.
import assert from "node:assert/strict";
import { cp, mkdir, realpath, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeConfigWriter } from "./agentConfigFake.mjs";
import { createRequestStore } from "../requests/store.mjs";
import { createRequestDelivery } from "../requests/delivery.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("../agentTemplates", import.meta.url));
export const RONDA = "ronda-0f9e8d7c6b";
export const MANTAUI = "mantaui-1a2b3c4d5e";
export const ATLAS = "atlas-2233445566";
export const agentMarkdown = (name, isolation = "worktree", extra = "") =>
  `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: ${isolation}\n${extra}---\nYou are ${name}.\n`;

export async function makeAgentProjectFixture(base, { scout = false, canonicalFolders = false, extra = "" } = {}) {
  const templatesDir = join(base, "templates");
  const writeAgent = async (slug, text) => {
    const dir = join(templatesDir, slug);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "agent.md"), text);
  };
  await writeAgent("dev", agentMarkdown("Dev", "worktree", extra));
  if (scout) await writeAgent("scout", agentMarkdown("Scout", "none", extra));
  for (const t of ["manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  if (extra) {
    // the Architect runs on a model somebody named too (the shipped template names none: each box's migration gives it one)
    const file = join(templatesDir, "architect", "agent.md");
    await writeFile(file, (await readFile(file, "utf8")).replace("---\n", `---\n${extra}`));
  }
  const folders = {}, dirSlug = new Map();
  for (const [slug, dir] of [[RONDA, "ronda"], [MANTAUI, "mantaui"], [ATLAS, "atlas"]]) {
    const folder = join(base, "projects", dir);
    await mkdir(folder, { recursive: true });
    const real = await realpath(folder);
    folders[slug] = canonicalFolders ? real : folder;
    dirSlug.set(real, slug);
  }
  return { templatesDir, folders, dirSlug };
}

export function projectRegistry(world, calls = {}) {
  const identify = (dir) => world.dirSlug.has(dir) ? { slug: world.dirSlug.get(dir) } : null;
  const copy = (p) => ({ ...p, paths: [...p.paths] });
  return {
    identify: async (dir) => { calls.identify?.push(dir); return identify(dir); },
    lookup: async (dir) => { calls.lookup?.push(dir); return identify(dir); },
    list: async () => world.projectsList ?? [...world.projects.values()].map(copy),
    get: async (slug) => world.projects.has(slug) ? copy(world.projects.get(slug)) : null,
  };
}

export function agentProjectEngineDeps(world) {
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  return {
    editConfig: fakeConfigWriter(config),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    retryDelayMs: 0,
    oc: {
      listMessages: async (sid) => world.messages[sid] ?? [],
      readSession: async (sid) => world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" },
      sessionExists: async (id) => !!world.sessions[id],
    },
  };
}

export async function checkUntrackedLaunches(t, makeFixture, { sessionId, projectSlug, launch, jobCount }) {
  let delivery, dispatches = 0;
  const f = await makeFixture({ requestDelivery: { dispatch: (input) => {
    assert.equal(++dispatches, 1, "dispatch must not re-enter itself");
    return delivery.dispatch(input);
  } } });
  const path = join(f.base, "requests.sqlite"), store = createRequestStore({ path });
  delivery = createRequestDelivery({ store, path });
  t.after(async () => { delivery.close(); store.close(); await f.cleanup(); });
  for (const off of [false, true]) {
    if (off) {
      store.enroll({ sessionId, projectSlug, enabled: true });
      store.enroll({ sessionId, projectSlug, enabled: false });
    }
    dispatches = 0;
    const before = jobCount(f);
    const result = await launch(f);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(jobCount(f), before + 1);
    assert.equal(store.list({}).requests.length, 0);
  }
}
