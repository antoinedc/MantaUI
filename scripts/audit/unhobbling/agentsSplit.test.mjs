import test from "node:test";
import assert from "node:assert/strict";
import { applyEdits, coreIndex, destPath, parseOriginal, plan, render, splitBlocks, verify } from "./agentsSplit.mjs";

const ORIGINAL = [
  "# AGENTS.md — intro",
  "",
  "Pipeline text.",
  "",
  "## Alpha rule",
  "",
  "First paragraph of alpha.",
  "wrapped line.",
  "",
  "- item one",
  "  continues here",
  "- item two",
  "",
  "```",
  "## not a heading, inside a fence",
  "",
  "- not a list item",
  "```",
  "",
  "**History:** it used to be different.",
  "",
  "## Beta notes",
  "",
  "Beta body.",
  "",
  "<!-- manta:knowledge:start -->",
  "## Project rules (managed by Manta)",
  "",
  "- a managed rule",
  "<!-- manta:knowledge:end -->",
  "",
].join("\n");

test("splitBlocks is lossless and starts blocks at paragraphs, headings and top-level list items, never inside a fence", () => {
  const blocks = splitBlocks(ORIGINAL.split("<!-- manta")[0]);
  assert.equal(blocks.join(""), ORIGINAL.split("<!-- manta")[0]);
  const starts = blocks.map((b) => b.split("\n")[0]);
  assert.deepEqual(starts, [
    "# AGENTS.md — intro",
    "Pipeline text.",
    "## Alpha rule",
    "First paragraph of alpha.",
    "- item one",
    "- item two",
    "```",
    "**History:** it used to be different.",
    "## Beta notes",
    "Beta body.",
  ]);
  assert.match(blocks[6], /not a list item/, "the fenced block stays whole");
});

test("parseOriginal separates the preamble, the ## sections and the managed block", () => {
  const p = parseOriginal(ORIGINAL);
  assert.deepEqual(p.sections.map((s) => s.heading), ["## Alpha rule", "## Beta notes"]);
  assert.equal(p.preamble.join("").trim().split("\n").length, 3);
  assert.match(p.managed, /^<!-- manta:knowledge:start -->[\s\S]*<!-- manta:knowledge:end -->\n$/);
  assert.equal([...p.preamble, ...p.sections.flatMap((s) => s.blocks)].join("") + p.managed, ORIGINAL);
});

const MAP = {
  preamble: "core",
  sections: [
    { heading: "## Alpha rule", dest: "area:src/a", rules: [{ only: "**History:**", dest: "history:alpha" }, { only: "- item one", dest: "core" }] },
    { heading: "## Beta notes", dest: "note:beta" },
  ],
  notes: { beta: { title: "Beta", trigger: "when touching beta", areas: ["src/a"] } },
  areas: { "src/a": { title: "A area" } },
  edits: [],
};

test("plan routes every block once: a section default, an `only` override, and the preamble", () => {
  const p = plan(parseOriginal(ORIGINAL), MAP);
  const where = (needle) => p.placed.filter((x) => x.block.includes(needle)).map((x) => x.dest);
  assert.deepEqual(where("First paragraph"), ["area:src/a"]);
  assert.deepEqual(where("item one"), ["core"]);
  assert.deepEqual(where("item two"), ["area:src/a"]);
  assert.deepEqual(where("it used to be different"), ["history:alpha"]);
  assert.deepEqual(where("Beta body"), ["note:beta"]);
  assert.deepEqual(where("Pipeline text"), ["core"]);
  assert.equal(p.placed.map((x) => x.block).join("") + p.managed, ORIGINAL);
});

test("a `from` rule moves its block and the blocks after it until the next rule", () => {
  const map = { ...MAP, sections: [{ heading: "## Alpha rule", dest: "core", rules: [{ from: "- item one", dest: "note:beta" }] }, MAP.sections[1]] };
  const p = plan(parseOriginal(ORIGINAL), map);
  assert.deepEqual(p.placed.filter((x) => x.sectionHeading === "## Alpha rule").map((x) => x.dest), ["core", "core", "note:beta", "note:beta", "note:beta", "note:beta"]);
});

test("a section missing from the map, a rule that matches nothing and a bad destination all fail loudly", () => {
  assert.throws(() => plan(parseOriginal(ORIGINAL), { ...MAP, sections: [MAP.sections[0]] }), /"## Beta notes".*not in the map/);
  assert.throws(() => plan(parseOriginal(ORIGINAL), { ...MAP, sections: [{ ...MAP.sections[0], rules: [{ only: "no such block", dest: "core" }] }, MAP.sections[1]] }), /rule "no such block".*matches no block/);
  assert.throws(() => plan(parseOriginal(ORIGINAL), { ...MAP, sections: [{ ...MAP.sections[0], dest: "somewhere" }, MAP.sections[1]] }), /destination "somewhere"/);
  assert.throws(() => plan(parseOriginal(ORIGINAL), { ...MAP, sections: [...MAP.sections, { heading: "## Gone", dest: "core" }] }), /"## Gone".*not in the original/);
});

test("destPath names the file of each destination kind", () => {
  assert.equal(destPath("core"), "AGENTS.md");
  assert.equal(destPath("area:src/server/tracker"), "src/server/tracker/AGENTS.md");
  assert.equal(destPath("note:delegation"), "docs/repo-notes/delegation.md");
  assert.equal(destPath("history:old"), "docs/history/old.md");
});

test("render + verify: a faithful split passes, and a dropped block is reported by its first line", () => {
  const p = plan(parseOriginal(ORIGINAL), MAP);
  const files = render(p, MAP, { coreHead: "## Where things live\n\nsee area files.\n" });
  assert.deepEqual(Object.keys(files).sort(), ["AGENTS.md", "docs/history/alpha.md", "docs/repo-notes/beta.md", "src/a/AGENTS.md"]);
  assert.match(files["AGENTS.md"], /## Where things live/);
  assert.match(files["AGENTS.md"].trimEnd(), /<!-- manta:knowledge:end -->$/, "the managed block stays last in the core");
  assert.deepEqual(verify(ORIGINAL, files, MAP), { lost: [], blocks: p.placed.length + 1 });
  const broken = { ...files, "src/a/AGENTS.md": files["src/a/AGENTS.md"].replace("- item two", "- item 2") };
  assert.deepEqual(verify(ORIGINAL, broken, MAP).lost.map((l) => l.split("\n")[0]), ["- item two"]);
});

test("a section split over several files names its heading where its text continues", () => {
  const p = plan(parseOriginal(ORIGINAL), MAP);
  const files = render(p, MAP, { coreHead: "" });
  assert.match(files["docs/history/alpha.md"], /<!-- from "## Alpha rule" -->\n\n\*\*History:\*\*/);
  assert.match(files["src/a/AGENTS.md"], /\n## Alpha rule\n/);
});

test("applyEdits replaces one stated text and fails when the text is absent or ambiguous", () => {
  assert.equal(applyEdits("a five b", [{ find: "five", replace: "ten" }]), "a ten b");
  assert.throws(() => applyEdits("a b", [{ find: "five", replace: "ten" }]), /not found/);
  assert.throws(() => applyEdits("five five", [{ find: "five", replace: "ten" }]), /2 times/);
});

test("verify applies the map's edits first, so a deliberate correction is not 'lost' and its old text is", () => {
  const map = { ...MAP, edits: [{ find: "Beta body.", replace: "Beta body, corrected." }] };
  const p = plan(parseOriginal(applyEdits(ORIGINAL, map.edits)), map);
  const files = render(p, map, { coreHead: "" });
  assert.deepEqual(verify(ORIGINAL, files, map).lost, []);
  assert.match(files["docs/repo-notes/beta.md"], /Beta body, corrected\./);
});

test("preambleRules move a block of the text before the first section, and fail when they match nothing", () => {
  const map = { ...MAP, preambleRules: [{ only: "Pipeline text", dest: "note:beta" }] };
  const p = plan(parseOriginal(ORIGINAL), map);
  assert.deepEqual(p.placed.filter((x) => x.block.includes("Pipeline text")).map((x) => x.dest), ["note:beta"]);
  assert.deepEqual(p.placed.filter((x) => x.block.startsWith("# AGENTS.md")).map((x) => x.dest), ["core"]);
  assert.throws(() => plan(parseOriginal(ORIGINAL), { ...MAP, preambleRules: [{ only: "no such text", dest: "core" }] }), /rule "no such text" in "the preamble" matches no block/);
});

test("coreIndex lists every note and every area of the map, so the core cannot miss or invent one", () => {
  const text = coreIndex(MAP);
  assert.match(text, /`src\/a\/`/);
  assert.match(text, /- `beta` — when touching beta/);
});
