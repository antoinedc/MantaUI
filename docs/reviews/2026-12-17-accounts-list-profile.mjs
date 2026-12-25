// Offline profile of accounts:list with the live box's seat shape (10 Claude seats, 1 Codex seat).
// Fake tokens only; never touches ~/.manta. Usage: node profile-accounts-list.mjs <worktree> [blockMs] [idleMs] [ocMs]
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHook } from "node:async_hooks";

const [wt, blockMs = "0", idleMs = "0", ocMs = "0"] = process.argv.slice(2);
const { createAccountsService, identityFromProfile } = await import(join(wt, "src/server/accounts.mjs"));
const { createAccountsManager } = await import(join(wt, "src/server/accountsManager.mjs"));

const root = await mkdtemp(join(tmpdir(), "acct-prof-"));
const seatsRoot = join(root, "secrets", "accounts");
const storePath = join(root, "state", "accounts.json");
const claudeLivePath = join(root, "home", ".claude", ".credentials.json");
await mkdir(join(root, "home", ".claude"), { recursive: true });
await mkdir(join(root, "state"), { recursive: true });
const creds = (a) => JSON.stringify({ claudeAiOauth: { accessToken: a, refreshToken: `r-${a}`, expiresAt: 9e12 } });
const org = { uuid: "org-A", name: "Org", organization_type: "claude_team", rate_limit_tier: "default_claude_max_5x" };
const profiles = {};
const seats = [];
for (let i = 1; i <= 10; i++) {
  const dir = join(seatsRoot, "claude", `seat-${i}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ".credentials.json"), creds(`tok-${i}`));
  profiles[`tok-${i}`] = { account: { uuid: `u-${i}`, email: `s${i}@example.com` }, organization: org };
  seats.push({ id: `seat-${i}`, label: `Seat ${i}`, email: `s${i}@example.com`, accountUuid: `u-${i}`, credentialDir: dir, status: "ok" });
}
await writeFile(claudeLivePath, creds("tok-1"));
const cdir = join(seatsRoot, "codex", "seat-1");
await mkdir(cdir, { recursive: true });
const codexEntry = { type: "oauth", access: "ca", refresh: "cr", expires: 9e12, accountId: "cx-1" };
await writeFile(join(cdir, "auth.json"), JSON.stringify({ openai: codexEntry }));
await writeFile(
  storePath,
  JSON.stringify({
    version: 1,
    providers: {
      claude: { mode: "auto", activeSeatId: "seat-1", accounts: [{ id: "acct-1", label: "A", orgId: "org-A", orgName: "Org", plan: null, seats: seats.slice(0, 5) }, { id: "acct-2", label: "B", orgId: "org-A", orgName: "Org", plan: null, seats: seats.slice(5) }] },
      codex: { mode: "manual", activeSeatId: "seat-1", accounts: [{ id: "acct-1", label: "ChatGPT", orgId: null, orgName: null, plan: null, seats: [{ id: "seat-1", label: "Seat 1", email: null, accountUuid: "cx-1", credentialDir: cdir, status: "expired" }] }] },
    },
  }),
);

let ocCalls = 0;
let profileCalls = 0;
const fetchImpl = async (_url, init) => {
  profileCalls++;
  const tok = String(init?.headers?.Authorization ?? "").replace("Bearer ", "");
  const p = profiles[tok];
  return { ok: Boolean(p), status: p ? 200 : 401, json: async () => p };
};
const readLiveCodex = async () => {
  ocCalls++;
  if (+ocMs) await new Promise((r) => setTimeout(r, +ocMs));
  return codexEntry;
};
const quiet = { warn() {}, log() {} };
const accounts = createAccountsService({ storePath, seatsRoot, claudeLivePath, readLiveCodex, fetchImpl, log: quiet });
const mgr = createAccountsManager({
  accounts,
  seatAssigner: { assignments: () => ({}), forgetSeat: async () => {}, sessionAssignment: () => null },
  listSeatSnapshots: () => [],
  claudeLogin: { start() {}, cancel() {} },
  codex: { startConnect() {}, readLive: readLiveCodex, restoreEntry() {} },
  log: quiet,
});

// Count async resources that complete via libuv (FSREQ*, TCP, timers excluded) during one call.
let fsReqs = 0;
const hook = createHook({ init(_id, type) { if (type.startsWith("FSREQ")) fsReqs++; } });

// Simulated saturated main thread: block `blockMs`, yield `idleMs`, repeat.
let stop = false;
if (+blockMs > 0) {
  (function burn() {
    if (stop) return;
    const until = Date.now() + +blockMs;
    while (Date.now() < until) {}
    setTimeout(burn, +idleMs);
  })();
}

async function run(label, force) {
  ocCalls = 0; profileCalls = 0; fsReqs = 0;
  if (force) await accounts.discover({ force: true });
  ocCalls = 0; profileCalls = 0; fsReqs = 0;
  hook.enable();
  const t0 = performance.now();
  const res = await mgr.list();
  const ms = performance.now() - t0;
  hook.disable();
  console.log(`${label}: ${ms.toFixed(0)} ms, fs requests=${fsReqs}, opencode credential reads=${ocCalls}, profile calls=${profileCalls}, providers=${res.providers.length}, claude seats=${res.providers[0]?.accounts?.flatMap((a) => a.seats).length}`);
}

await run("first list (cold: discovery runs)", false);
await run("second list (discovery cached <60 s)", false);
// Make discovery stale again (as every list does once a minute).
await run("list right after a forced discovery", true);
// Proposed: the seat states come from memory (the seat table), only the view is built per call.
const { buildProviderView } = await import(join(wt, "src/server/accountsViews.mjs"));
const table = { claude: await accounts.seatStates("claude"), codex: await accounts.seatStates("codex") };
ocCalls = 0; fsReqs = 0; hook.enable();
const t1 = performance.now();
const store = await accounts.getStore();
const views = ["claude", "codex"].map((p) => buildProviderView({ provider: p, state: store.providers[p], states: table[p], seatSnapshots: [], assignments: {}, routingActive: true, nowMs: Date.now() }));
const ms1 = performance.now() - t1; hook.disable();
console.log(`from the seat table: ${ms1.toFixed(1)} ms, fs requests=${fsReqs}, opencode credential reads=${ocCalls}, providers=${views.filter(Boolean).length}`);
stop = true;
process.exit(0);
