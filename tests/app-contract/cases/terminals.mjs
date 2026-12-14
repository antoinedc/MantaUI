// Area: terminals. The /pty WebSocket (iOS and the web client), the pty:* RPC channels with `pty` events on /events (desktop), the
// launcher modes. A terminal is a real login shell in the project's folder; AI CLIs are stand-ins that print how they were launched
// (fixture/build.mjs), so no login or model is involved.
//
// Today a PTY has no scrollback recovery and dies with its socket: "reconnect" here means a NEW socket with the same session key
// gets a fresh shell in the same directory (spec §13.2 item 1; the daemon's replay-on-reattach is new behaviour, not this contract).

import { sleep } from "./_kit.mjs";

const text = (frames) => frames.map((f) => (f.binary ? f.data.toString("utf8") : f.text ?? JSON.stringify(f))).join("");
const strip = (s) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");

async function open(ctx, query) {
  const sock = ctx.client.pty(query);
  await sock.opened();
  return sock;
}
async function until(ctx, sock, needle, what, timeoutMs = 15_000) {
  await ctx.until(() => strip(text(sock.frames)).includes(needle), { what, timeoutMs, intervalMs: 100 });
}

export const cases = [
  {
    id: "pty-shell",
    area: "terminals",
    title: "/pty: open a shell in the project folder, type, resize, exit with a code, reconnect with the same key",
    surfaces: ["pty:ws /pty", "pty:ws /pty client→server data", "pty:ws /pty client→server resize", "pty:ws /pty server→client bytes", "pty:ws /pty close (exit code)"],
    async run(ctx) {
      const cwd = ctx.fixture.projects.alpha;
      const s1 = await open(ctx, { session: "contract-shell", cwd, cols: 100, rows: 30 });
      s1.send({ type: "data", data: "echo MARK-$((6*7)); pwd; stty size\n" });
      await until(ctx, s1, "MARK-42", "the shell to echo MARK-42");
      await until(ctx, s1, "30 100", "the shell to report the opened size 30 100");
      const out1 = strip(text(s1.frames));
      ctx.expect(out1.includes(cwd), "the shell starts in the cwd the client asked for");
      s1.send({ type: "resize", cols: 120, rows: 40 });
      await sleep(300);
      s1.send({ type: "data", data: "stty size\n" });
      await until(ctx, s1, "40 120", "the shell to report the new size 40 120");
      ctx.expect(s1.frames.some((f) => f.binary || typeof f.text === "string"), "terminal output arrives as raw frames");
      s1.send({ type: "data", data: "exit 3\n" });
      const closed = await s1.closedWithin(15_000);
      const reason = JSON.parse(closed.reason || "{}");
      ctx.expect(reason.kind === "exit" && reason.code === 3, `the close frame carries the exit code, got ${JSON.stringify(closed)}`);
      // reconnect: a new socket, same session key → a fresh shell in the same directory
      const s2 = await open(ctx, { session: "contract-shell", cwd, cols: 80, rows: 24 });
      s2.send({ type: "data", data: "echo AGAIN-$((7*7)); pwd\n" });
      await until(ctx, s2, "AGAIN-49", "the reconnected shell to answer");
      ctx.expect(strip(text(s2.frames)).includes(cwd), "the reconnected shell is in the same directory");
      ctx.expect(!strip(text(s2.frames)).includes("MARK-42"), "today a reconnect gets a fresh shell, not the old scrollback");
      s2.close();
      ctx.observe("the shell session as the client saw it", ["pty:ws /pty", "pty:ws /pty client→server data", "pty:ws /pty client→server resize", "pty:ws /pty server→client bytes", "pty:ws /pty close (exit code)"], {
        echoedExpression: true,
        startedInCwd: true,
        sizeAtOpen: "30 100",
        sizeAfterResize: "40 120",
        closeCode: closed.code,
        closeReason: reason,
        reconnectFreshShell: true,
      });
    },
  },
  {
    id: "pty-launchers",
    area: "terminals",
    title: "/pty launcher modes: a registered AI CLI starts with its saved flags, an unknown launcher is a plain shell, a hidden one is refused",
    surfaces: ["pty:ws /pty server→client error", "rpc:launchers:list", "rpc:launchers:set-flag"],
    async run(ctx) {
      const cwd = ctx.fixture.projects.alpha;
      const list = await ctx.rpc("launchers:list", [], { name: "launchers:list" });
      ctx.expect(list.result.some((l) => l.id === "claude" && l.flags.some((f) => f.key === "skipPermissions" && f.value === true)), "claude is listed with its default flag on");
      ctx.expect(!list.result.some((l) => l.id === "claude-auth-login"), "hidden launchers are not listed");
      const claude = await open(ctx, { session: "contract-claude", cwd, launcher: { id: "claude" } });
      await until(ctx, claude, "STUB-claude argv:", "the claude stand-in to start");
      ctx.expect(strip(text(claude.frames)).includes("STUB-claude argv: --dangerously-skip-permissions"), "a launcher without flags gets the box's saved options");
      claude.close();
      const off = await ctx.rpc("launchers:set-flag", [{ id: "claude", key: "skipPermissions", value: false }], { name: "turn the claude flag off" });
      ctx.expect(off.result?.flags?.find((f) => f.key === "skipPermissions")?.value === false, "set-flag returns the updated row");
      const claude2 = await open(ctx, { session: "contract-claude-2", cwd, launcher: { id: "claude" } });
      await until(ctx, claude2, "STUB-claude argv:", "the claude stand-in to start again");
      ctx.expect(strip(text(claude2.frames)).includes("STUB-claude argv: \n") || /STUB-claude argv:\s*\n/.test(strip(text(claude2.frames))), "with the flag off the CLI starts without it");
      claude2.close();
      await ctx.rpc("launchers:set-flag", [{ id: "claude", key: "skipPermissions", value: true }], { name: "turn the claude flag back on" });
      const codex = await open(ctx, { session: "contract-codex", cwd, launcher: { id: "codex" } });
      await until(ctx, codex, "STUB-codex argv:", "the codex stand-in to start");
      codex.close();
      const unknown = await open(ctx, { session: "contract-unknown", cwd, launcher: { id: "no-such-cli" } });
      unknown.send({ type: "data", data: "echo PLAIN-$((2*3))\n" });
      await until(ctx, unknown, "PLAIN-6", "an unknown launcher to fall back to a plain shell");
      unknown.close();
      const hidden = ctx.client.pty({ session: "contract-hidden", cwd, launcher: { id: "claude-auth-login" } });
      const closed = await hidden.closedWithin(10_000);
      ctx.expect(closed.code === 1008, `a hidden launcher is refused with close 1008, got ${closed.code}`);
      const err = hidden.frames.find((f) => f.type === "error");
      ctx.expect(err?.error === "launcher_not_allowed", `the refusal says launcher_not_allowed, got ${JSON.stringify(hidden.frames)}`);
      const noKey = ctx.client.pty({ cwd });
      const closed2 = await noKey.closedWithin(10_000);
      ctx.expect(closed2.code === 1008 && noKey.frames.some((f) => f.error === "session_required"), "a socket without a session key is refused session_required");
      const refused = await ctx.client.refusedUpgrade("/pty", { session: "x" }, { useToken: false });
      ctx.expect(refused.refused === true && refused.status === 401, `/pty without a token is refused 401, got ${JSON.stringify(refused)}`);
      ctx.observe("how /pty refuses", ["pty:ws /pty server→client error"], { hidden: { code: closed.code, frame: err }, noSession: { code: closed2.code, frame: noKey.frames.find((f) => f.error) }, noToken: refused });
    },
  },
  {
    id: "pty-rpc",
    area: "terminals",
    title: "desktop terminals: pty:spawn / write / resize / kill over /rpc, output arrives as `pty` events on /events",
    surfaces: ["rpc:pty:spawn", "rpc:pty:write", "rpc:pty:resize", "rpc:pty:kill", "event:pty"],
    async run(ctx) {
      const cwd = ctx.fixture.projects.beta;
      const ev = ctx.client.events({ kinds: ["pty"] });
      await ev.opened();
      const key = "contract-desktop-pty";
      const spawned = await ctx.rpc("pty:spawn", [{ sessionKey: key, cwd, cols: 90, rows: 28 }], { name: "pty:spawn" });
      ctx.expect(spawned.status === 200, `pty:spawn answered ${spawned.status} ${JSON.stringify(spawned.body)}`);
      await ctx.rpc("pty:write", [key, "echo RPCMARK-$((8*8)); stty size\n"], { name: "pty:write" });
      await ctx.until(() => ev.frames.filter((f) => f.kind === "pty" && f.payload?.sessionKey === key && f.payload?.kind === "data").map((f) => f.payload.data).join("").includes("RPCMARK-64"), { what: "pty data events with the echoed text", intervalMs: 100 });
      await ctx.rpc("pty:resize", [key, 110, 36], { name: "pty:resize" });
      await ctx.rpc("pty:write", [key, "stty size\n"], { name: "pty:write (size)" });
      await ctx.until(() => ev.frames.filter((f) => f.kind === "pty").map((f) => f.payload?.data ?? "").join("").includes("36 110"), { what: "the new size to be reported", intervalMs: 100 });
      await ctx.rpc("pty:kill", [key], { name: "pty:kill" });
      await ctx.until(() => ev.frames.some((f) => f.kind === "pty" && f.payload?.kind === "exit" && f.payload?.sessionKey === key), { what: "the pty exit event", timeoutMs: 15_000, intervalMs: 100 });
      ctx.observeEvents("the pty events of a desktop terminal", ["event:pty"], ev.frames, { only: (k) => k === "pty", chain: [] });
      ev.close();
    },
  },
];
