// #76 profile gate: with the box's real shape (10 Claude seats + 1 Codex seat), an accounts:list that reads
// the seat table makes NO filesystem request and NO opencode credential call. Before the change every
// list rebuilt the seat states from disk and opencode (41 file requests + 2 opencode calls, 96 + 5 when
// discovery was due) — see docs/reviews/2026-12-17-fix-design-accounts-list-latency.md.
// Fake tokens, a temp dir; nothing under the real state home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHook } from "node:async_hooks";
import { createAccountsService } from "./accounts.mjs";
import { createAccountsManager } from "./accountsManager.mjs";
import { createSeatTable, readSeatStatesFrom } from "./seatTable.mjs";

const quiet = { warn() {}, log() {} };
const creds = (a) => JSON.stringify({ claudeAiOauth: { accessToken: a, refreshToken: `r-${a}`, expiresAt: 9e12 } });
const org = { uuid: "org-A", name: "Org", organization_type: "claude_team", rate_limit_tier: "default_claude_max_5x" };

async function boxShape() {
  const root = await mkdtemp(join(tmpdir(), "acct-io-"));
  const seatsRoot = join(root, "secrets", "accounts");
  const storePath = join(root, "state", "accounts.json");
  const claudeLivePath = join(root, "home", ".claude", ".credentials.json");
  await mkdir(join(root, "home", ".claude"), { recursive: true });
  await mkdir(join(root, "state"), { recursive: true });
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
  const acct = (id, seatList) => ({ id, label: id, orgId: "org-A", orgName: "Org", plan: null, seats: seatList });
  await writeFile(
    storePath,
    JSON.stringify({
      version: 1,
      providers: {
        claude: { mode: "auto", activeSeatId: "seat-1", accounts: [acct("acct-1", seats.slice(0, 5)), acct("acct-2", seats.slice(5))] },
        codex: { mode: "manual", activeSeatId: "seat-1", accounts: [{ ...acct("acct-1", [{ id: "seat-1", label: "Seat 1", email: null, accountUuid: "cx-1", credentialDir: cdir, status: "ok" }]), orgId: null, orgName: null }] },
      },
    }),
  );
  const counts = { opencode: 0 };
  const fetchImpl = async (_url, init) => {
    const p = profiles[String(init?.headers?.Authorization ?? "").replace("Bearer ", "")];
    return { ok: Boolean(p), status: p ? 200 : 401, json: async () => p };
  };
  const readLiveCodex = async () => (counts.opencode++, codexEntry);
  const accounts = createAccountsService({ storePath, seatsRoot, claudeLivePath, readLiveCodex, fetchImpl, log: quiet });
  return { root, accounts, counts, readLiveCodex };
}

test("accounts:list from the seat table: 0 filesystem requests and 0 opencode calls per call after the first build (10 + 1 seats)", async () => {
  const { root, accounts, counts, readLiveCodex } = await boxShape();
  try {
    const table = createSeatTable({ readStates: (p) => accounts.seatStates(p), timers: { set: () => 0, clear() {} }, log: quiet });
    await table.rebuild();
    assert.ok(counts.opencode > 0, "building the table is what reads opencode");
    const mgr = createAccountsManager({
      accounts,
      seatAssigner: { assignments: () => ({}), forgetSeat: async () => {}, sessionAssignment: () => null },
      readSeatStates: readSeatStatesFrom(table, (p) => accounts.seatStates(p)),
      claudeLogin: { start() {}, cancel() {} },
      codex: { startConnect() {}, readLive: readLiveCodex, restoreEntry() {} },
      log: quiet,
    });
    await accounts.getStore(); // the store itself is cached after the first read; it is not what this gate is about

    let fsRequests = 0;
    const hook = createHook({ init: (_id, type) => type.startsWith("FSREQ") && fsRequests++ });
    counts.opencode = 0;
    hook.enable();
    let res;
    try {
      for (let i = 0; i < 3; i++) res = await mgr.list();
    } finally {
      hook.disable();
    }
    assert.deepEqual(res.providers.map((p) => [p.provider, p.accounts.flatMap((a) => a.seats).length]), [["claude", 10], ["codex", 1]]);
    assert.equal(fsRequests, 0, "no file read");
    assert.equal(counts.opencode, 0, "no opencode credential call");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
