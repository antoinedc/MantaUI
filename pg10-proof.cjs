const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const NODE = "node --import ./scripts/testSandbox.mjs --test";
const VT = "npx vitest run";
const EL = "(xvfb-run -a /root/repo/node_modules/electron/dist/electron --no-sandbox scripts/visual/wm-pages-electron.cjs 2>&1 | grep -c FAIL | grep -v '^0$')";
const M = [
  // item 1
  ["gate: any open authorized", "src/main/windowSecurity.ts", "      const at = wanted === null ? -1 : clicks.findIndex((c) => c.href === wanted);\n      if (at < 0) return false;", "      return true;\n      const at = 0;\n      if (at < 0) return false;", `${VT} src/main/windowSecurity.test.ts`],
  ["gate: no time window", "src/main/windowSecurity.ts", "clicks = clicks.filter((c) => t - c.at <= windowMs);", "clicks = clicks.filter(() => true);", `${VT} src/main/windowSecurity.test.ts`],
  ["gate: a click is not spent by an open", "src/main/windowSecurity.ts", "clicks.splice(at, 1); // one click, one open", "// (kept)", `${VT} src/main/windowSecurity.test.ts`],
  ["gate: any frame may report", "src/main/windowSecurity.ts", "if (!parent || parent.parent || !sameDocumentAddress(parent.url, trust.appUrl)) return false;\n  try {\n    const u", "try {\n    const u", `${VT} src/main/windowSecurity.test.ts`],
  ["reporter: untrusted clicks reported", "src/preload/pageLinkReporter.ts", "    if (!event.isTrusted) return;\n", "", `${VT} src/preload/pageLinkReporter.test.ts`],
  ["frame: no preload decision on the desktop (opens itself)", "src/renderer/work/PageFrame.tsx", "  if (preload) {", "  if (false as boolean && preload) {", `${VT} src/renderer/work/PageFrame.test.tsx`],
  ["frame: fail open without the activation API", "src/renderer/work/PageFrame.tsx", "if (!activation?.isActive) return REFUSED;", "if (activation && !activation.isActive) return REFUSED;", `${VT} src/renderer/work/PageFrame.test.tsx`],
  ["frame: a refusal is silent", "src/renderer/work/PageFrame.tsx", "refusal && say(refusal)", "refusal && undefined", `${VT} src/renderer/work/PageFrame.test.tsx`],
  ["electron: the gate lets any open through", "src/main/windowSecurity.ts", "      const at = wanted === null ? -1 : clicks.findIndex((c) => c.href === wanted);\n      if (at < 0) return false;", "      return true;\n      const at = 0;\n      if (at < 0) return false;", EL],
  ["electron: the preload reports untrusted clicks", "src/preload/pageLinkReporter.ts", "    if (!event.isTrusted) return;\n", "", `npm run build >/dev/null 2>&1; ${EL}`],
  // item 2
  ["confine: follows a final link", "src/server/work/confinedFile.mjs", "constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK", "constants.O_RDONLY | constants.O_NONBLOCK", `${NODE} src/server/work/deliver.test.mjs`],
  ["confine: no place check", "src/server/work/confinedFile.mjs", "if (!inside(root, place)) throw", "if (false) throw", `${NODE} src/server/work/deliver.test.mjs`],
  ["confine: cap not enforced while reading", "src/server/work/confinedFile.mjs", "if (total > maxBytes) throw new ConfinedFileError(\"too-large\", \"too large\");\n      chunks", "chunks", `${NODE} src/server/work/deliver.test.mjs`],
  ["confine: reads the path again after the check", "src/server/work/confinedFile.mjs", "    const chunks = [];\n    let total = 0;\n    for (;;) {\n      const buf = Buffer.allocUnsafe(Math.min(CHUNK", "    if (true) { const { readFile } = await import(\"node:fs/promises\"); return await readFile(lexical); }\n    const chunks = [];\n    let total = 0;\n    for (;;) {\n      const buf = Buffer.allocUnsafe(Math.min(CHUNK", `${NODE} src/server/work/deliver.test.mjs`],
  ["store: read follows links", "src/server/work/pageStore.mjs", "constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK", "constants.O_RDONLY | constants.O_NONBLOCK", `${NODE} src/server/work/pageStore.test.mjs`],
  ["store: write follows links", "src/server/work/pageStore.mjs", "constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW", "constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC", `${NODE} src/server/work/pageStore.test.mjs`],
  // item 3
  ["versions: oldest 200 kept", "src/server/work/artifactBook.mjs", "ORDER BY created_at DESC, id DESC LIMIT ?", "ORDER BY created_at ASC, id ASC LIMIT ?", `${NODE} src/server/work/artifactBook.test.mjs`],
  ["versions: numbered by position in the list", "src/server/work/artifactBook.mjs", "version: total - i,", "version: newest.length - i,", `${NODE} src/server/work/artifactBook.test.mjs`],
  // item 4
  ["share: link not recorded", "src/server/work/pageShare.mjs", "      book.record({", "      (() => {})({", `${NODE} src/server/work/pageTools.test.mjs`],
  ["share: recorded for you (Ready)", "src/server/work/pageShare.mjs", "forUser: false, createdAt", "forUser: true, createdAt", `${NODE} src/server/work/pageTools.test.mjs`],
  // item 5
  ["draft: not kept", "src/renderer/work/PageComposer.tsx", "    setDraft(lineage, v);\n", "", `${VT} src/renderer/work/PagePanel.test.tsx`],
  ["draft: not restored on mount", "src/renderer/work/PageComposer.tsx", "useState(() => getDraft(lineage))", 'useState("")', `${VT} src/renderer/work/PagePanel.test.tsx`],
  ["draft: one note for every page", "src/renderer/work/PagePanel.tsx", "lineage={page.lineage}", 'lineage="all"', `${VT} src/renderer/work/PagePanel.test.tsx`],
  ["draft: lineage per version", "src/server/work/artifactBook.mjs", ".update(r.version_key)", ".update(r.id)", `${NODE} src/server/work/artifactBook.test.mjs src/server/work/pageTools.test.mjs`],
  // item 6
  ["guard: nested frames navigate", "src/main/windowSecurity.ts", "if (!parent || parent.parent) return false;\n  if (!sameDocumentAddress(parent.url, trust.appUrl)) return false;\n  let target", "if (!parent) return false;\n  if (!sameDocumentAddress(parent.url, trust.appUrl)) return false;\n  let target", `${VT} src/main/windowSecurity.test.ts`],
  ["guard: any parent document", "src/main/windowSecurity.ts", "if (!sameDocumentAddress(parent.url, trust.appUrl)) return false;\n  let target", "let target", `${VT} src/main/windowSecurity.test.ts`],
  ["guard: any origin", "src/main/windowSecurity.ts", "if (!trust.boxOrigin || target.origin !== trust.boxOrigin) return false;", "if (false) return false;", `${VT} src/main/windowSecurity.test.ts`],
];
let bad = 0;
for (const [name, file, from, to, cmd] of M) {
  const orig = fs.readFileSync(file, "utf8");
  if (!orig.includes(from)) { console.log(`?? ${name}: pattern not found in ${file}`); bad++; continue; }
  fs.writeFileSync(file, orig.split(from).join(to));
  const r = spawnSync("bash", ["-lc", cmd], { encoding: "utf8", timeout: 600000 });
  fs.writeFileSync(file, orig);
  const electron = cmd.includes("electron");
  const failed = electron ? r.status === 0 : r.status !== 0; // (the electron command prints the count of FAIL lines and succeeds only when there are some)
  if (!failed) bad++;
  console.log(`${failed ? "RED (good)" : "STILL GREEN (BAD)"}  ${name}`);
}
console.log(bad ? `PROOF PROBLEMS: ${bad}` : "ALL MUTATIONS WENT RED");
