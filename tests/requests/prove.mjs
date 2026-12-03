// Mutation proof for the new regression checks, run only in the throwaway VM.
import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
const cases = [
  ["src/renderer/requests/readFence.ts", "    if (generation !== this.generation || !Number.isSafeInteger(watermark) || watermark < this.watermark) return false;", "", "src/renderer/requests/readFence.test.ts", "rejects prior-connection"],
  ["src/renderer/requests/readFence.ts", "row.currentAnswer?.requestRevision === row.requestRevision ? row.currentAnswer : null", "row.currentAnswer", "src/renderer/requests/readFence.test.ts", "never offers"],
  ["src/renderer/agents/FleetPage.tsx", "<RequestsSection read={requests} projects={data?.projects} />", "null", "src/renderer/requests/FleetRequests.test.tsx", "Fleet reads"],
  ["src/main/requestDownload.ts", "return target;", 'return "";', "src/main/requestDownload.test.ts", "saves exact CSV"],
  ["src/main/requestDownload.ts", 'createHash("sha256").update(bytes).digest("hex") !== input.sha256', "false", "src/main/requestDownload.test.ts", "never saves changed"],
  ["src/main/requestDownload.ts", "u.origin !== box.origin", "false", "src/main/requestDownload.test.ts", "refuses foreign"],
  ["src/main/requestViewerPolicy.ts", 'u.protocol === "https:" && u.origin === box.origin', "true", "src/main/requestViewerPolicy.test.ts", "only permits"],
  ["src/main/requestViewerPolicy.ts", "if (isRequestTicket(current, boxUrl) || isRequestTicket(initiator, boxUrl)) return false;", "", "src/main/requestViewerPolicy.test.ts", "denies self-navigation"],
  ["src/renderer/requests/RequestOutput.tsx", "const path = await bridge(", "const path = await Promise.resolve(\"\"); await bridge(", "src/renderer/requests/RequestsInteraction.test.tsx", "keeps finding"],
  ["src/renderer/requests/RequestOutput.tsx", 'a.availability === "expired"', "false", "src/renderer/requests/RequestsInteraction.test.tsx", "shows no default older"],
  ["src/renderer/requests/RequestsChat.tsx", "row.source.span.userMessageId === message.info.id", "true", "src/renderer/requests/RequestsInteraction.test.tsx", "chat annotates"],
  ["src/renderer/requests/client.ts", "q.state = { ...q.state, loading: false, error: !q.state.data, stale: !!q.state.data, unsupported: e instanceof RequestError && e.code === \"unsupported\" };", "q.state = { ...EMPTY, error: true };", "src/renderer/requests/client.test.tsx", "keeps last data"],
  ["src/renderer/requests/RequestDetails.tsx", 'setPage(null); setError("The report changed. Reload its pages.");', 'setError("Unexpected page");', "src/renderer/requests/client.test.tsx", "detects a stale evidence"],
  ["src/renderer/requests/api.ts", "parsed.origin !== box.origin", "false", "src/renderer/requests/client.test.tsx", "refuses a foreign viewer"],
  ["src/renderer/requests/client.ts", "q.pages++;", "q.pages = 1;", "src/renderer/requests/client.test.tsx", "rebuilds every opened request page"],
  ["src/renderer/chatUtils.ts", "? \"Couldn't confirm this was sent — check pending messages\"", "? null", "src/renderer/requests/readFence.test.ts", "does not claim a prompt"],
  ["src/main/requestViewerPolicy.ts", "if (viewerActive && input.type", "if (false && input.type", "src/main/requestViewerPolicy.test.ts", "relays Escape only"],
];
for (const [file, from, to, test, name] of cases) {
  const original = await readFile(file, "utf8");
  if (!original.includes(from)) throw new Error(`Mutation anchor missing: ${file} ${name}`);
  try {
    await writeFile(file, original.replaceAll(from, to));
    const r = spawnSync("npx", ["vitest", "run", test, "-t", name], { encoding: "utf8" });
    if (r.status === 0 || !r.stdout.includes("failed")) throw new Error(`Mutation did not fail its test: ${name}\n${r.stdout}\n${r.stderr}`);
    console.log(`RED without covered change: ${name}`);
  } finally { await writeFile(file, original); }
  const restored = spawnSync("npx", ["vitest", "run", test, "-t", name], { encoding: "utf8" });
  if (restored.status !== 0) throw new Error(`Restored test failed: ${name}\n${restored.stdout}\n${restored.stderr}`);
  console.log(`GREEN restored: ${name}`);
}
