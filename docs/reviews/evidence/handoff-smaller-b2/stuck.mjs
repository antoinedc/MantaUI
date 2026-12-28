// Presses left "waiting" with nothing running, busy or due (doubt A). Same model as fuzz.mjs KIND=press.
import { createSim } from "./sim.mjs";
const N = +process.env.N || 1500, RESTART = process.env.RESTART === "1", HANG = +process.env.HANG || 0;
const stuck = []; let presses = 0;
for (let seed = 1; seed <= N; seed++) {
  const S = createSim({ seed, pHang: HANG }); const { r } = S; const t0 = S.t; S.mode = "suggest";
  S.accept("ses_p", "msg_first", "prompt");
  S.at(S.between([0, 150_000]), () => { presses++; S.life.engine.create({ sessionId: "ses_p", trigger: "button", start: true }).catch(() => {}); });
  const k = Math.floor(r() * 7); for (let i = 0; i < k; i++) { const kind = ["user", "queue", "result", "note"][Math.floor(r() * 4)]; const id = `msg_${kind}_${i}`; S.at(S.between([0, 300_000]), () => { const e = S.life.engine; (kind === "user" ? e.admitPrompt({ sessionId: "ses_p", text: id, messageID: id }) : kind === "queue" ? e.admitOwnedPrompt({ sessionId: "ses_p", text: id, messageID: id }) : kind === "result" ? e.admitSynthetic("ses_p", { id, text: id }) : e.admitOwnedSynthetic("ses_p", { id, text: id })).catch(() => {}); }); }
  if (RESTART) S.at(S.between([5_000, 200_000]), () => { S.boot(); S.life.engine.recover().catch(() => {}); });
  S.at(400_000, function tick() { void S.life.engine.maintain(); if (S.t < t0 + 3_000_000) S.at(60_000, tick); }); // the box's one-minute maintenance
  await S.run(t0 + 3_600_000);
  const e = S.life.engine; const w = Object.values(e._state.records).filter((x) => x.internal.press && x.state === "requested");
  let m = "ok"; if (process.env.MAINT) { m = "hung"; e.maintain().then(() => (m = "ok")); await S.run(S.t + 60_000); }
  if (w.length || m === "hung") stuck.push([seed, w.map((x) => `collided=${!!x.internal.collided} switching=${e.isSwitching("ses_p")}`), m]);
}
console.log("presses", presses, "left waiting for good", stuck.filter((x) => x[1].length).length, "maintenance hung", stuck.filter((x) => x[2] === "hung").length, JSON.stringify(stuck.slice(0, 12))); process.exit(0);
