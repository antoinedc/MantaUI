// Run on a snapshot's builder, as the worker's user, after the recipe's install command: the release's own runner notes that it
// ran for these lock files, so a task doesn't install again. `setup` must be the very string tasks are given.
// node record-setup.mjs <release folder> <project folder> <file holding the command>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [release, project, setupFile] = process.argv.slice(2);
const { recordSetup } = await import(pathToFileURL(join(release, "src/worker/runner.mjs")).href);
await recordSetup(project, readFileSync(setupFile, "utf8"));
