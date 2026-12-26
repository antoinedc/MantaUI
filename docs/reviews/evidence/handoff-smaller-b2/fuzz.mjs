import { createSim } from "./sim.mjs";
const N = +process.env.N || 500, KIND = process.env.KIND ?? "auto", END = process.env.END ?? "none", RESTART = process.env.RESTART === "1";
const F = { pLost: +process.env.LOST || 0, pHang: +process.env.HANG || 0 };
const tally = {}, bad = []; const inc = (k) => (tally[k] = (tally[k] ?? 0) + 1);
process.on("unhandledRejection", (e) => { inc("unhandled:" + (e?.message ?? e)); });
for (let seed = 1; seed <= N; seed++) {
  if (process.env.SEED && seed !== +process.env.SEED) continue;
  const S = createSim({ seed, ...F }); const out = new Map(); const { r } = S; const t0 = S.t; let endRes = null, lives = 0;
  const send = (kind, i) => { const id = `msg_${kind}_${i}`; const L = S.life; const e = L.engine; const mine = lives; out.set(id, "unknown");
    const p = kind === "user" ? e.admitPrompt({ sessionId: "ses_p", text: id, messageID: id }) : kind === "queue" ? e.admitOwnedPrompt({ sessionId: "ses_p", text: id, messageID: id }) : kind === "result" ? e.admitSynthetic("ses_p", { id, text: id }) : e.admitOwnedSynthetic("ses_p", { id, text: id });
    p.then((x) => out.set(id, x?.held ? "held" : "accepted"), (x) => out.set(id, x?.rpcStatus ? "refused" : `error`)); };
  // the turn that puts the chat over budget (auto) / that the press waits for
  S.mode = KIND === "auto" ? "auto" : "suggest";
  S.accept("ses_p", "msg_first", "prompt");
  let pressed; if (KIND === "press") S.at(S.between([0, 150_000]), () => { if (endRes) return; S.life.engine.create({ sessionId: "ses_p", trigger: "button", start: true }).then((x) => (pressed = x), (e) => (pressed = e.message)); });
  const k = Math.floor(r() * 7); for (let i = 0; i < k; i++) { const kind = ["user", "queue", "result", "note"][Math.floor(r() * 4)]; S.at(S.between([0, 300_000]), () => send(kind, i)); }
  if (END !== "none") S.at(S.between([20_000, 260_000]), () => { const h = S.life.rpc; const sid = S.window.sid; const p = END === "clear" ? h["opencode:clear-session"]({ sessionName: "proj", windowIndex: 3, cwd: "/p", title: "t" }) : END === "close" ? h["sessions:close"]({ project: "proj", windowIndex: 3, deleteConversation: true, expect: { opencodeSessionId: sid } }) : h["opencode:delete-session"]({ sessionId: sid, sessionName: "proj", windowIndex: 3 }); endRes = "pending"; const a = S.t; S.endSid = sid; S.endCreates = null; p.then((x) => { endRes = x?.ok === false ? "refused:" + x.error : "done"; S.endMs = S.t - a; S.endCreates = S.creates.length; }, (e) => { endRes = "refused:" + e.message; S.endMs = S.t - a; }); });
  if (RESTART) S.at(S.between([5_000, 200_000]), () => { S.boot(); lives++; S.life.engine.recover().catch(() => inc("recover-failed")); });
  await S.run(t0 + 3_600_000);
  const problems = [];
  const e = S.life.engine, st = e._state, live = S.live();
  for (const [id, o] of out) { const l = S.landed.get(id) ?? []; inc(`${id.split("_")[1]}:${o}${l.length ? "" : ":none"}`);
    if (l.length > 1) problems.push(`${id} in ${l}`);
    if ((o === "accepted" || o === "held") && l.length === 0) problems.push(`${id} ${o} LOST${S.held.includes(id) ? " (reported)" : ""}`);
    if (o === "refused" && l.length) problems.push(`${id} refused but landed`);
    if (o === "unknown" && !RESTART) problems.push(`${id} never answered`); }
  const recs = Object.values(st.records); for (const x of recs) inc(`rec:${x.state}${x.reason ? ":" + x.reason : ""}`);
  const commits = recs.filter((x) => x.state === "committed"); if (commits.length > 1) inc("several-commits");
  for (const x of commits) if ((S.landed.get(x.messageId) ?? []).length !== 1) problems.push(`opening ${S.landed.get(x.messageId)}`);
  const orphans = S.creates.filter((c) => S.sessions.has(c) && !st.links[c]); if (orphans.length) problems.push(`orphan ${orphans}`);
  if (END === "none" || endRes?.startsWith("refused")) { if (S.window?.sid !== live) problems.push(`window ${S.window?.sid} live ${live}`); }
  if (END !== "none") { inc("end:" + endRes); if (endRes === "pending" || !endRes) problems.push("end never settled"); (tally.endMax = Math.max(tally.endMax ?? 0, Math.round(S.endMs ?? 0)));
    if (endRes === "done") { if (END === "clear" && S.window?.sid !== "ses_fresh") problems.push(`cleared window shows ${S.window?.sid}`); if (S.creates.length > S.endCreates) problems.push("created after end"); if (END !== "clear" && S.sessions.has(S.endSid)) problems.push("not deleted"); } }
  if (S.sessions.has(live)) { if (e.isSwitching(live)) problems.push("still switching"); if (!e.acquireOperation(live, "probe")) problems.push("operation still held"); const h = e.thread(live).handoff; if (h?.state === "running" || h?.paused) problems.push(`row ${JSON.stringify(h)}`); }
  if (Object.values(st.held).some((x) => x.length)) problems.push(`left held ${JSON.stringify(Object.entries(st.held).map(([a, b]) => [a, b.length]))}`);
  if (problems.length) bad.push([seed, problems, endRes]);
}
console.log(JSON.stringify(tally, null, 1)); console.log("BAD", bad.length); for (const b of bad.slice(0, 12)) console.log(JSON.stringify(b)); process.exit(0);
