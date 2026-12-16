import { test } from "node:test";
import assert from "node:assert/strict";
import { renderShellCapArms, shellCapArmOfSession, splitByShellCapArm } from "./shellCapArms.mjs";

const meta = (arm) => JSON.stringify({ manta: arm ? { shellCap: arm } : {} });

test("the arm of a session is the stamp on its metadata; no stamp, a bad value or unreadable metadata is no arm", () => {
  assert.equal(shellCapArmOfSession(meta("on")), "on");
  assert.equal(shellCapArmOfSession({ manta: { shellCap: "off" } }), "off");
  assert.equal(shellCapArmOfSession(meta(null)), null);
  assert.equal(shellCapArmOfSession(JSON.stringify({ manta: { shellCap: "maybe" } })), null);
  assert.equal(shellCapArmOfSession("{not json"), null);
  assert.equal(shellCapArmOfSession(undefined), null);
});

test("per arm: sessions, $ and calls per session, and the shell output's size and carry; other tools and unstamped sessions are left out", () => {
  const metas = { a1: meta("on"), a2: meta("on"), b1: meta("off"), chat: meta(null) };
  const reqs = [
    { s: "a1", cost: 1 }, { s: "a1", cost: 1 }, { s: "a2", cost: 2 }, // on: 3 calls, $4, 2 sessions
    { s: "b1", cost: 6 }, { s: "b1", cost: 2 }, { s: "b1", cost: 2 }, { s: "b1", cost: 2 }, // off: 4 calls, $12, 1 session
    { s: "chat", cost: 100 },
  ];
  const tools = [
    { s: "a1", seq: 1, name: "shell", out: 12_000 }, { s: "a2", seq: 1, name: "bash", out: 8_000 },
    { s: "b1", seq: 1, name: "shell", out: 50_000 },
    { s: "a1", seq: 2, name: "read", out: 99_999 }, { s: "chat", seq: 1, name: "shell", out: 77_777 },
  ];
  const arms = splitByShellCapArm({ reqs, tools, metaOf: (sid) => metas[sid], carry: (_s, _seq, chars) => chars / 1000 });
  assert.deepEqual(arms.on, { sessions: 2, calls: 3, usd: 4, shellResults: 2, shellChars: 20_000, shellCarryUsd: 20, usdPerSession: 2, callsPerSession: 1.5 });
  assert.deepEqual(arms.off, { sessions: 1, calls: 4, usd: 12, shellResults: 1, shellChars: 50_000, shellCarryUsd: 50, usdPerSession: 12, callsPerSession: 4 });
  const text = renderShellCapArms(arms).join("\n");
  assert.match(text, /on\s+2 sessions\s+\$2\.00\/session\s+1\.5 calls\/session/);
  assert.match(text, /on vs off: \$\/session -83\.3%, calls\/session -62\.5%/);
});
