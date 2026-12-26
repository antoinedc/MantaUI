import { createSim } from "./sim.mjs";
// one press on a busy lead chat: box results / prompts arrive at random (exponential gaps); turn and write lengths vary
const N = 150;
for (const [name, write] of [["write 30-60s", [30e3, 60e3]], ["write 60-110s", [60e3, 110e3]]]) for (const gapMin of [2, 5, 10, 20]) for (const mix of ["prompts", "results"]) {
  const c = {}; let lost = 0, dup = 0;
  for (let seed = 1; seed <= N; seed++) {
    const S = createSim({ seed, write, turn: [15e3, 120e3], over: 100_000 }); S.mode = "suggest"; const t0 = S.t; let i = 0; const ids = [];
    const next = () => S.at(-Math.log(1 - S.r()) * gapMin * 60e3, () => { const id = `msg_${i++}`; if (S.t - t0 < 40 * 60e3) { const e = S.life.engine; const p = mix === "prompts" ? e.admitOwnedPrompt({ sessionId: "ses_p", text: id, messageID: id }) : e.admitOwnedSynthetic("ses_p", { id, text: id }); p.then(() => ids.push(id), () => {}); next(); } });
    next(); let rec; S.at(10 * 60e3, () => S.life.engine.create({ sessionId: "ses_p", trigger: "button", start: true }).then((x) => (rec = x.id), () => (rec = "refused")));
    await S.run(t0 + 3600e3);
    const x = S.life.engine._state.records[rec]; const k = !x ? "refused" : x.state === "ready" ? "suggestion" : x.state; c[k] = (c[k] ?? 0) + 1;
    for (const id of ids) { const l = (S.landed.get(id) ?? []).length; if (!l) lost++; if (l > 1) dup++; }
  }
  console.log(name, `one ${mix} per ${gapMin} min`, JSON.stringify(c), `lost ${lost} doubled ${dup}`);
}
process.exit(0);
