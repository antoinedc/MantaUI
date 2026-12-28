// A project's other names and finding it by any of them. Made-up names only.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkChoice } from "./chooser.mjs";
import { COMMANDS, projectOf } from "./commands.mjs";
import { createNames, headingNames, labelOf, projectByName, withAka } from "./names.mjs";
import { TEXTS } from "./text.mjs";

const PROJECTS = [{ slug: "harbor", name: "Harbor", aka: ["Seaport"] }, { slug: "lantern", name: "Lantern" }, { slug: "cedar-notes", name: "Cedar Notes" }];

test("a heading gives a name, cut at a dash, colon or bracket, with 'formerly X' kept", () => {
  assert.deepEqual(headingNames("# Seaport — the dock app"), ["Seaport"]);
  assert.deepEqual(headingNames("# Seaport: docks"), ["Seaport"]);
  assert.deepEqual(headingNames("# Sea-Port (formerly Dockyard)"), ["Sea-Port", "Dockyard"]);
  assert.deepEqual(headingNames("# AGENTS.md — context for future sessions"), []);
  assert.deepEqual(headingNames("# Overview"), []);
  assert.deepEqual(headingNames("# The best dock app ever made"), []);
  assert.deepEqual(headingNames("Seaport\n"), []);
});

test("another name that is Manta, the project's own, or shared by two projects is dropped", () => {
  const out = withAka([{ slug: "a", name: "Harbor" }, { slug: "b", name: "Lantern" }], new Map([["a", ["Manta", "harbor", "Seaport", "Dock"]], ["b", ["Dock", "Harbor"]]]));
  assert.deepEqual(out, [{ slug: "a", name: "Harbor", aka: ["Seaport"] }, { slug: "b", name: "Lantern" }]);
});

test("the other names come from the oldest folder's name and the first line of AGENTS.md, else README.md", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "voice-names-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, "dockside");
  await mkdir(main);
  await writeFile(join(main, "AGENTS.md"), "# AGENTS.md\n");
  await writeFile(join(main, "README.md"), "# Seaport\nwords\n# Other\n");
  const named = createNames({ foldersOf: async () => [join(root, "a-newer-worktree"), main] });
  const [p] = await named([{ slug: "harbor", name: "Harbor" }]);
  assert.deepEqual(p.aka, ["dockside", "Seaport"]);
  assert.equal(labelOf(p), "Harbor (also called dockside, Seaport)");
});

test("a folder that can't be looked up leaves the project its own name, and says so", async () => {
  const warnings = [];
  const named = createNames({ foldersOf: async () => { throw new Error("nope"); }, warn: (w) => warnings.push(w) });
  assert.deepEqual(await named([{ slug: "harbor", name: "Harbor" }]), [{ slug: "harbor", name: "Harbor" }]);
  assert.equal(warnings.length, 1);
});

test("a project is found by any of its names; otherwise the closest two are offered", () => {
  assert.equal(projectByName(PROJECTS, "seaport").project.slug, "harbor");
  assert.equal(projectByName(PROJECTS, "cedarnotes").project.slug, "cedar-notes");
  assert.equal(projectByName(PROJECTS, "Harbor (also called Seaport)").project.slug, "harbor");
  assert.deepEqual(projectByName(PROJECTS, "Lanbor").closest.sort(), ["Harbor", "Lantern"]);
  assert.deepEqual(projectByName([PROJECTS[0]], "Harbour"), { closest: [] });
  assert.deepEqual(projectByName(PROJECTS, "them"), { closest: [] });
});

test("the commands and the chooser's checks take another name, and ask 'A or B?' for an unsure one", () => {
  const ctx = { projects: PROJECTS, t: TEXTS.en, screen: { project: null } };
  assert.deepEqual(projectOf(ctx, "Seaport"), { slug: "harbor", name: "Harbor" });
  assert.match(projectOf(ctx, "Lanbor").ask, /^(Harbor or Lantern|Lantern or Harbor)\?$/);
  const check = (project) => checkChoice({ kind: "command", name: "open_project", args: { project } }, { words: "open it", projects: PROJECTS, commands: COMMANDS, screen: ctx.screen });
  assert.equal(check("Seaport").args.project, "Harbor");
  assert.match(check("Lanbor").question, / or /);
});
