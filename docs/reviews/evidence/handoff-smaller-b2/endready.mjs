// Doubt B, forced: the box stops right after the written text is saved; a clear, delete or nothing comes 0-6 s after it is back.
import { createSim } from "./sim.mjs";
const N = +process.env.N || 600, END = process.env.END ?? "clear", HANG = +process.env.HANG || 0, c = {}, bad = []; const inc = (k) => (c[k] = (c[k] ?? 0) + 1);
for (let seed = 1; seed <= N; seed++) {
  const S = createSim({ seed, pHang: HANG, over: 100_000 }); const { r } = S, out = new Map(); S.mode = "suggest"; let endRes = "none", hit = false, atEnd = null;
  const E = () => S.life.engine; const send = (id, owned) => (owned ? E().admitOwnedSynthetic("ses_p", { id, text: id }) : E().admitSynthetic("ses_p", { id, text: id })).then(() => out.set(id, "ok"), (e) => out.set(id, e?.rpcStatus ? "refused" : "error"));
  S.at(1000, () => E().create({ sessionId: "ses_p", trigger: "button", start: true }).catch(() => {}));
  S.at(5000, () => send("msg_early", r() < 0.5));
  const end = () => { const h = S.life.rpc; endRes = "pending"; const p = END === "clear" ? h["opencode:clear-session"]({ sessionName: "proj", windowIndex: 3, cwd: "/p", title: "t" }) : h["opencode:delete-session"]({ sessionId: "ses_p", sessionName: "proj", windowIndex: 3 }); p.then((x) => { endRes = x?.ok === false ? "refused" : "done"; atEnd = Object.values(S.life.engine._state.records)[0].state; }, () => (endRes = "refused")); };
  // looks at each save as it lands on the simulated disk
  let disk = null; Object.defineProperty(S, "disk", { get: () => disk, set: (j) => { disk = j; if (hit) return; const d = Object.values(JSON.parse(j).records)[0]; if (d?.state !== "ready" || !d.internal.writing) return; hit = true;
    S.boot(); S.life.engine.recover().catch(() => {}); if (r() < 0.5) S.at(S.between([0, 300]), () => send("msg_late", true)); if (END !== "none") S.at(S.between([0, 6000]) * r(), end); } });
  await S.run(S.t + 3_600_000); if (!hit) { inc("not hit"); continue; }
  const rec = Object.values(E()._state.records)[0]; inc(`end ${endRes}, handoff ${atEnd} -> ${rec.state}`); const p = [];
  for (const [id, o] of out) { const l = (S.landed.get(id) ?? []).length; if (o === "ok" && l !== 1) p.push(`${id} landed ${l}`); }
  if (endRes === "pending") p.push("end never settled"); if (Object.values(E()._state.held).some((q) => q.length)) p.push("left held"); if (endRes === "done" && atEnd !== "committed" && rec.state === "committed") p.push("old work runs after the end"); if (endRes === "done" && END === "clear" && S.window?.sid !== "ses_fresh") p.push("wrong window");
  if (p.length) bad.push([seed, p]);
}
const k = {}; for (const [, p] of bad) for (const x of p) k[x] = (k[x] ?? 0) + 1; console.log(JSON.stringify(c), "BAD", bad.length, JSON.stringify(k), JSON.stringify(bad.slice(0, 3))); process.exit(0);
