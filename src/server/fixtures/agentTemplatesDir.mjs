// fixtures/agentTemplatesDir.mjs — a temp base folder holding the agents root and a copy of the real agent templates
// (dev, manta, architect), the way the agents engine tests lay out a box.
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** @returns {Promise<{ base: string, root: string, templatesDir: string }>} */
export async function agentTemplatesBase(prefix, realTemplates) {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const root = join(base, "agents");
  const templatesDir = join(base, "templates");
  await mkdir(templatesDir, { recursive: true });
  for (const t of ["dev", "manta", "architect"]) await cp(join(realTemplates, t), join(templatesDir, t), { recursive: true });
  return { base, root, templatesDir };
}
