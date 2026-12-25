// Test machine only: opens every reader through the prototype overlay and makes the shared fixture store all its conversations in the archive.
import { readFileSync, writeFileSync } from "node:fs";
if (process.cwd() !== "/work") { console.error("refused: not the test machine"); process.exit(2); }
const edit = (f, pairs) => { let s = readFileSync(f, "utf8"); for (const [a, b] of pairs) { if (!s.includes(a)) throw Error(`${f}: no "${a}"`); s = s.replace(a, b); } writeFileSync(f, s); };
const imp = `import { overlay as __overlay } from "../../docs/reviews/2026-12-24-history-archive/overlay.mjs";\n`;
edit("src/server/opencodeDb.mjs", [["import { homedir }", imp + "import { homedir }"], ["dbHandle = new mod.DatabaseSync(path, { readOnly: true });", "dbHandle = __overlay(new mod.DatabaseSync(path, { readOnly: true }), `${path}.archive`);"]]);
edit("src/server/dbWorker.mjs", [["import { parentPort }", imp + "import { parentPort }"], ["handle = new sqlite.DatabaseSync(path, { readOnly: true });", "handle = __overlay(new sqlite.DatabaseSync(path, { readOnly: true }), `${path}.archive`);"]]);
const fx = "src/server/fixtures/opencodeV2DbFixture.mjs", s = readFileSync(fx, "utf8"), at = s.indexOf("  return {\n    dbPath,");
if (at < 0) throw Error("fixture changed");
writeFileSync(fx, `import { moveOut as __moveOut } from "../../../docs/reviews/2026-12-24-history-archive/overlay.mjs";\n` + s.slice(0, at) + "  __moveOut(dbPath, `${dbPath}.archive`, () => true);\n" + s.slice(at));
