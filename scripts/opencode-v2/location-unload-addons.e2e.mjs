#!/usr/bin/env node
// Unloading a chat's folder must not change what the chat sends next: the REAL pinned OpenCode V2 binary (2.0.30) with the REAL Manta add-ons,
// and a scripted model and box. Folder A is unloaded before the last turn, folder B is not; between the two turns the box's brief and tool
// set change, so anything the add-ons forgot shows. A background session that had paused must also keep its 1-hour cache (the run waits 5.3
// minutes for that pause). No API spend.
//
//   node scripts/opencode-v2/location-unload-addons.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG); the live opencode and manta-server are never contacted.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { startLedBox } from "./shell-kit.mjs";

const PACK = join(dirname(fileURLToPath(import.meta.url)), "../../docs/opencode-plugins-v2");
const results = [];
const check = (name, ok, detail = "") => {
  results.push(!!ok);
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${detail ? `  [${String(detail).slice(0, 600)}]` : ""}`);
};

// sends the FINAL Anthropic request (after every Manta add-on) to the scripted model
const REDIRECT = `import { Plugin } from "@opencode/plugin"
export default Plugin.define({
  id: "e2e.anthropic-redirect",
  async setup(ctx: any) {
    await ctx.session.hook("http.request", async (event: any) => {
      const req: Request = event.request
      const u = new URL(req.url)
      if (u.hostname !== "api.anthropic.com") return
      event.request = new Request(process.env.E2E_MODEL + u.pathname, { method: req.method, headers: { "content-type": "application/json" }, body: await req.clone().text() })
    })
  },
})
`;

let work = 0;
let changed = false; // the box's brief and tool set after the unload
const mock = await startMockAnthropic({ decideFn: () => ({ kind: "text", text: "ok" }) });
const { box } = await startLedBox({
  "/api/agents/lead-brief": () => ({ text: changed ? "LEAD-BRIEF-CHANGED" : "LEAD-BRIEF" }),
  "/api/agents/running-work": () => ({ text: `WORK GOING ON: ${++work}` }),
  "/api/agents/tool-set": () => ({ keep: changed ? [] : ["lead"] }),
  "/api/knowledge/briefing": () => ({ text: "PROJECT-BRIEFING", token: "t1" }),
  "/api/accounts/resolve": () => ({ seatId: null, live: true }),
});
const scratch = await mkdtemp(join(tmpdir(), "manta-unload-addons-"));
await writeFile(join(scratch, "zzz-anthropic-redirect.ts"), REDIRECT);
let sb;
try {
  const url = `http://127.0.0.1:${box.address().port}`;
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    dirs: ["chatA", "chatB", "jobA", "jobB"],
    config: { permission: { "*": "allow" } },
    plugins: [
      ...["manta", "manta-claude-max", "manta-optimizer"].map((name) => ({ src: join(PACK, name), name })),
      { src: join(scratch, "zzz-anthropic-redirect.ts"), name: "zzz-anthropic-redirect.ts" },
    ],
    env: { ANTHROPIC_API_KEY: "mock", E2E_MODEL: mock.url, MANTA_SERVER_URL: url, MANTA_ACCOUNTS_SERVER: url, MANTA_BOX_TOKEN: "ab34".repeat(8) },
  });
  const api = async (method, path, body) => {
    const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  const session = async (dir, more = {}) => (await api("POST", "/api/session", { location: { directory: sb.dirs[dir] }, model: { providerID: "anthropic", id: "claude-haiku-4-5" }, ...more })).data.id;
  /** One turn; returns the last tool-bearing request body it made the model see. */
  const turn = async (tag, id, i) => {
    await api("POST", `/api/session/${id}/prompt`, { text: `${tag} message ${i}` });
    await api("POST", `/api/experimental/session/${id}/wait`);
    const mine = mock.requests.filter((x) => x.body.tools?.length && JSON.stringify(x.body.messages).includes(`${tag} message ${i}`));
    if (!mine.length) throw new Error(`no request for ${tag} ${i}`);
    return mine.at(-1).body;
  };
  const strip = (x) => JSON.parse(JSON.stringify(x, (k, v) => (k === "cache_control" ? undefined : v)));
  const ttls = (body) => [...JSON.stringify(body).matchAll(/"cache_control":(\{[^}]*\})/g)].map((m) => JSON.parse(m[1]).ttl ?? "5m").join(",");

  const chatA = await session("chatA");
  const chatB = await session("chatB");
  const jobA = await session("jobA", { parentID: await session("jobA") });
  const jobB = await session("jobB", { parentID: await session("jobB") });
  await turn("JOBA", jobA, 1);
  await turn("JOBB", jobB, 1);
  console.log("waiting 5.3 minutes (a background session's first pause)");
  await new Promise((r) => setTimeout(r, 318_000));
  check("set-up: a background session that paused asks for the 1-hour cache", /^1h(,1h)*$/.test(ttls(await turn("JOBA", jobA, 2))));
  await turn("JOBB", jobB, 2);
  const last = {};
  for (const i of [1, 2, 3]) {
    last.A = await turn("CHATA", chatA, i);
    last.B = await turn("CHATB", chatB, i);
  }
  check("set-up: the chat's requests carry a box note", JSON.stringify(last.A.messages).includes("WORK GOING ON"));

  for (const dir of ["chatA", "jobA"]) await api("DELETE", `/api/debug/location?location[directory]=${encodeURIComponent(sb.dirs[dir])}`);
  changed = true;
  for (const [tag, id, before, what] of [["CHATA", chatA, last.A, "unloaded"], ["CHATB", chatB, last.B, "kept"]]) {
    const a = strip(before);
    const b = strip(await turn(tag, id, 4));
    const first = a.messages.findIndex((m, k) => JSON.stringify(m) !== JSON.stringify(b.messages[k]));
    check(`folder ${what}: no message already sent changed`, first === -1, `message ${first}: ${JSON.stringify(a.messages[first])} → ${JSON.stringify(b.messages[first])}`);
    check(`folder ${what}: same system text, though the brief changed on the box`, JSON.stringify(a.system) === JSON.stringify(b.system));
    check(`folder ${what}: same tools, though the tool set changed on the box`, JSON.stringify(a.tools) === JSON.stringify(b.tools));
  }
  const afterA = ttls(await turn("JOBA", jobA, 3));
  check("folder unloaded: the background session keeps its 1-hour cache", /^1h(,1h)*$/.test(afterA), afterA);
} finally {
  await sb?.stop();
  await mock.close();
  box.close();
  await rm(scratch, { recursive: true, force: true });
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
