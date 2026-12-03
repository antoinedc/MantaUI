// Upgrade contract for the proactive consultation wording. Behaviour is exercised by the live recording-tool replay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, cp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine } from "./agents.mjs";

const templates = fileURLToPath(new URL("./agentTemplates", import.meta.url));
// Current main before this fix; pins the installed release, not a moving history index.
const before = {
  manta: "4a1873ab8f17eff4f5429ddb7ab9f8cd80519c29ca92e1b512a910d477f0ee72",
  architect: "f35ef34c642375c4b1ddec94aa73d6480e553570acbd149cfa54602c1a736ca7",
};

async function box(customize = (s) => s) {
  const temp = await mkdtemp(join(tmpdir(), "proactive-rollout-"));
  const root = join(temp, "agents");
  const originals = {};
  for (const slug of ["manta", "architect"]) {
    originals[slug] = await readFile(join(templates, slug, ".versions", before[slug]), "utf8");
    const filter = (src) => !/\/\.(history\.json|versions)$/.test(src);
    await cp(join(templates, slug), join(root, slug), { recursive: true, filter });
    await cp(join(templates, slug), join(root, slug, ".base"), { recursive: true, filter });
    await mkdir(join(root, slug, "home"), { recursive: true });
    await writeFile(join(root, slug, ".base/agent.md"), originals[slug]);
    await writeFile(join(root, slug, "agent.md"), customize(originals[slug], slug));
  }
  const engine = createAgentsEngine({ root, templatesDir: templates, home: "/h", retryDelayMs: 0,
    isGitRepo: async () => true, log: { warn() {} }, editConfig: async () => ({ ok: true, changed: false }), reload: async () => ({ ok: true }),
    oc: { readSession: async () => ({ state: "missing" }), listMessages: async () => [] },
    delegate: { loadRecordsStrict: async () => [] }, tmux: { listProjects: async () => [] },
  });
  return { root, engine, originals, cleanup: () => rm(temp, { recursive: true, force: true }) };
}

test("existing pristine built-ins receive proactive consultation instructions at boot once", async () => {
  const b = await box();
  try {
    await b.engine.init();
    for (const slug of ["manta", "architect"]) {
      const current = await readFile(join(templates, slug, "agent.md"), "utf8");
      assert.notEqual(current, b.originals[slug], `${slug}: upgrade must actually change the old release`);
      assert.equal(await readFile(join(b.root, slug, "agent.md"), "utf8"), current);
      const changes = (await b.engine.history(slug)).filter((r) => r.origin?.kind === "template-update");
      assert.equal(changes.length, 1);
      assert.equal(changes[0].state, "applied");
      assert.equal(changes[0].needsClick, false);
    }
    await b.engine.init();
    for (const slug of ["manta", "architect"]) assert.equal((await b.engine.history(slug)).filter((r) => r.origin?.kind === "template-update").length, 1);
  } finally { await b.cleanup(); }
});

test("proactive built-in update preserves unrelated user instructions", async () => {
  const own = "\n## My preference\n\nUse short sentences.\n";
  const b = await box((text) => text + own);
  try {
    await b.engine.init();
    for (const slug of ["manta", "architect"]) {
      const current = await readFile(join(templates, slug, "agent.md"), "utf8");
      const live = await readFile(join(b.root, slug, "agent.md"), "utf8");
      assert.ok(live.includes("Use short sentences."));
      assert.notEqual(live, b.originals[slug] + own, "the template change must also land");
      assert.ok(live.includes(current.split("---").slice(2).join("---").trim()));
    }
  } finally { await b.cleanup(); }
});
