#!/usr/bin/env node
// Unloading a chat's folder must not change what the chat sends next, unless the box's instructions changed: the REAL pinned OpenCode V2
// binary (2.0.30) with the REAL Manta add-ons, and a scripted model and box. Folder A is unloaded (and later reloaded by a config reload),
// folder B is left alone. Unchanged instructions: not a byte differs. A changed brief or tool set reaches the chat, its earlier messages
// unchanged. A background session that had paused keeps its 1-hour cache (the run waits 5.3 minutes for that pause). Then a real compaction
// with several folders loaded: the chat gets current instructions and a fresh briefing from its first request on, and the box is told to
// reset once. No API spend.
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
let version = 1; // of the box's instructions: the lead brief, the tool set and the project briefing
let resets = 0;
const decideFn = (body) => {
  const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"));
  const last = body.messages.at(-1);
  const asked = textOf(last);
  // a compaction asks for a filled-in template: give its headings back
  if (/template/i.test(asked) && /^#+ /m.test(asked)) {
    const template = /<template>([^]*?)<\/template>/.exec(asked)?.[1] ?? asked.split("\n").filter((l) => /^#+ /.test(l)).map((l) => `${l}\n- none`).join("\n\n");
    return { kind: "text", text: template.trim() };
  }
  const answered = Array.isArray(last.content) && last.content.some((c) => c.type === "tool_result");
  const shell = body.tools?.find((x) => /^(shell|bash)$/.test(x.name))?.name;
  if (shell && !answered && asked.includes("RUNSHELL")) return { kind: "tool", name: shell, input: { command: "echo ran", description: "e2e" } };
  return { kind: "text", text: "ok" };
};
const mock = await startMockAnthropic({ decideFn });
const { box } = await startLedBox({
  "/api/agents/lead-brief": () => ({ text: `LEAD-BRIEF-V${version}.` }),
  "/api/agents/running-work": () => ({ text: `WORK GOING ON: ${++work}` }),
  "/api/agents/tool-set": () => ({ keep: version === 1 ? ["lead"] : [] }),
  "/api/knowledge/briefing": () => ({ text: `BRIEFING-V${version}.`, token: `t${version}` }),
  "/api/knowledge/briefing/reset": () => (resets++, { ok: true }),
  "/api/accounts/resolve": () => ({ seatId: null, live: true }),
});
const scratch = await mkdtemp(join(tmpdir(), "manta-unload-addons-"));
await writeFile(join(scratch, "zzz-anthropic-redirect.ts"), REDIRECT);
let sb;
try {
  const url = `http://127.0.0.1:${box.address().port}`;
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    dirs: ["chatA", "chatB", "chatC", "jobA", "jobB"],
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
  /** One turn; returns every tool-bearing request body it made the model see. */
  const requests = async (tag, id, i, more = "") => {
    const seen = mock.requests.length;
    await api("POST", `/api/session/${id}/prompt`, { text: `${tag} message ${i}${more}` });
    await api("POST", `/api/experimental/session/${id}/wait`);
    const mine = mock.requests.slice(seen).filter((x) => x.body.tools?.length && JSON.stringify(x.body.messages).includes(`${tag} message ${i}`));
    if (!mine.length) throw new Error(`no request for ${tag} ${i}`);
    return mine.map((x) => x.body);
  };
  const turn = async (tag, id, i) => (await requests(tag, id, i)).at(-1);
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

  const unload = (dir) => api("DELETE", `/api/debug/location?location[directory]=${encodeURIComponent(sb.dirs[dir])}`);
  /** How the request after `before` differs from it; `messages` is the first message already sent that changed (-1: none). */
  const compare = (before, after) => {
    const a = strip(before);
    const b = strip(after);
    return {
      messages: a.messages.findIndex((m, k) => JSON.stringify(m) !== JSON.stringify(b.messages[k])),
      system: JSON.stringify(a.system) === JSON.stringify(b.system),
      tools: JSON.stringify(a.tools) === JSON.stringify(b.tools),
    };
  };
  const brief = (body) => [...new Set(JSON.stringify(body.system).match(/LEAD-BRIEF-V\d+/g))].join(",");

  await unload("chatA");
  await unload("jobA");
  const a4 = await turn("CHATA", chatA, 4);
  const b4 = await turn("CHATB", chatB, 4);
  const same = compare(last.A, a4);
  check("unchanged instructions, folder unloaded: no byte already sent changed", same.messages === -1 && same.system && same.tools, JSON.stringify(same));
  const kept = compare(last.B, b4);
  check("unchanged instructions, folder kept: no byte already sent changed", kept.messages === -1 && kept.system && kept.tools, JSON.stringify(kept));
  const afterA = ttls(await turn("JOBA", jobA, 3));
  check("folder unloaded: the background session keeps its 1-hour cache", /^1h(,1h)*$/.test(afterA), afterA);

  version = 2;
  await unload("chatA");
  const a5 = await turn("CHATA", chatA, 5);
  const changed = compare(a4, a5);
  check("changed instructions, folder unloaded: the chat gets the new brief", brief(a5) === "LEAD-BRIEF-V2", brief(a5));
  check("changed instructions, folder unloaded: the chat gets the new tool set", !changed.tools);
  check("changed instructions, folder unloaded: earlier messages stay the same", changed.messages === -1, JSON.stringify(changed));

  version = 3;
  await api("POST", "/api/location/reload"); // what editing or adding an agent does
  await new Promise((r) => setTimeout(r, 3000));
  const a6 = await turn("CHATA", chatA, 6);
  check("changed instructions, config reload: the chat gets the new brief", brief(a6) === "LEAD-BRIEF-V3", brief(a6));
  check("changed instructions, config reload: earlier messages stay the same", compare(a5, a6).messages === -1);

  // ---- a real compaction, with every folder of this run loaded again ----
  for (const [i, dir] of ["chatB", "jobA", "jobB"].entries()) await turn(`OTHER${i}`, await session(dir), 1);
  const long = " a long message about the project and its history.".repeat(2500);
  const chatC = await session("chatC");
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 4; i++) await requests("CHATC", chatC, `${round}-${i}`, long);
    const old = version++;
    const resetsBefore = resets;
    await api("POST", `/api/session/${chatC}/compact`, {});
    // round 0: the next message is queued behind the compaction; round 1: it is sent once the compaction is over
    if (round === 1) await api("POST", `/api/experimental/session/${chatC}/wait`);
    const after = await requests("CHATC", chatC, `${round}-after`, " RUNSHELL");
    const records = (await api("GET", `/api/session/${chatC}/message?limit=50`)).data.filter((m) => m.type === "compaction");
    const how = round ? "sent after it" : "queued behind it";
    check(`set-up (${how}): opencode compacted the chat`, records.length === round + 1 && records.every((m) => m.status === "completed"), JSON.stringify(records.map((m) => [m.status, m.error])));
    check(`set-up (${how}): the reply has two requests`, after.length === 2, after.length);
    const told = after.map((b) => JSON.stringify(b.system).match(/(LEAD-BRIEF|BRIEFING)-V\d+/g)?.join(" "));
    check(`after a compaction (${how}): current instructions and a fresh briefing from the first request`, told.every((x) => x === `LEAD-BRIEF-V${old + 1} BRIEFING-V${old + 1}`), told.join(" | "));
    check(`after a compaction (${how}): the box is told to reset the briefing once`, resets - resetsBefore === 1, resets - resetsBefore);
  }
} finally {
  await sb?.stop();
  await mock.close();
  box.close();
  await rm(scratch, { recursive: true, force: true });
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
