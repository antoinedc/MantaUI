// The project's written rules as the settle check reads them (projectRules.mjs): the standing rules first, so the cut never drops them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectRules } from "./projectRules.mjs";
import { buildSettlePrompt, RULES_CEILING, RULES_MAX } from "./tracker/settle.mjs";

const block = (rule) => `<!-- manta:knowledge:start -->\n## Project rules (managed by Manta)\n\n- ${rule}\n<!-- manta:knowledge:end -->`;
const filler = (n) => "Some long description of the code.\n".repeat(Math.ceil(n / 35)).slice(0, n);

async function rules(agentsMd, brief = "") {
  const folder = await mkdtemp(join(tmpdir(), "project-rules-"));
  if (agentsMd !== null) await writeFile(join(folder, "AGENTS.md"), agentsMd);
  try {
    return await createProjectRules({ folderOf: async () => folder, readBrief: async () => brief })("p");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("a rule at the end of a 25 KB AGENTS.md is in the settle check's prompt, before the brief and the start of the file", async () => {
  const text = await rules(`# Title\n${filler(25_000)}\n${block("Technical questions are the lead's to decide.")}\n`, "Brief line.");
  assert.equal(text.length, RULES_MAX);
  const prompt = buildSettlePrompt({ questions: [{ id: 1, project: "p", text: "Q?" }], policy: null, rules: { p: text } });
  assert.ok(prompt.includes("Technical questions are the lead's to decide."));
  assert.ok(text.indexOf("Technical questions") < text.indexOf("Brief line."));
  assert.ok(text.indexOf("Brief line.") < text.indexOf("# Title"));
  assert.equal(text.split("Technical questions").length, 2, "the block is not repeated");
});

test("CRLF line endings don't shift what is read", async () => {
  const text = await rules(`# Title\r\nbody\r\n${block("Keep it small.")}\r\nafter\r\n`);
  assert.ok(text.startsWith("<!-- manta:knowledge:start -->"));
  assert.ok(text.includes("- Keep it small.\n<!-- manta:knowledge:end -->"));
  assert.ok(text.endsWith("after"));
});

test("a block and brief longer than 4 KB raise the cut to fit them, up to 8 KB", async () => {
  const fits = await rules(`${filler(9000)}\n${block("A rule.")}`, `${filler(5000)}END-OF-BRIEF`);
  assert.ok(fits.endsWith("END-OF-BRIEF"), "nothing of the rest is added once the standing part fills the cut");
  assert.ok(fits.length > RULES_MAX && fits.length < RULES_CEILING);
  const tooLong = await rules(block("A rule."), filler(12_000));
  assert.equal(tooLong.length, RULES_CEILING);
});

test("no AGENTS.md and no brief is verifiably no rules; an unreadable one throws", async () => {
  assert.equal(await rules(null), "");
  assert.equal(await rules(null, "B"), "Manta's brief for this project:\nB");
  const folder = await mkdtemp(join(tmpdir(), "project-rules-"));
  await mkdir(join(folder, "AGENTS.md"));
  await assert.rejects(createProjectRules({ folderOf: async () => folder, readBrief: async () => "" })("p"), /EISDIR/);
  await assert.rejects(createProjectRules({ folderOf: async () => folder, readBrief: async () => { throw new Error("no store"); }, readFile: async () => "x" })("p"), /no store/);
  await rm(folder, { recursive: true, force: true });
});
