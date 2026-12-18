import { buildScaleStore, SCALE_PROJECTS } from "../src/server/work/scaleFixture.mjs";
import { SQL } from "../src/server/work/statusReads.mjs";
import { STATEMENTS } from "../src/server/work/artifactBook.mjs";
const NOW = 1_800_000_000_000, H = 3600000;
for (const inWindow of [5000, 20000]) {
  const fx = buildScaleStore({ now: NOW, runsInWindow: inWindow });
  const h = fx.handle;
  const stripStart = Math.floor(NOW / H) * H + H - 24 * H;
  const args = { live: [], failed: [NOW - 86400000], strip: [stripStart, stripStart], doneSince: [NOW - 7 * 86400000, NOW - 86400000, JSON.stringify(Array.from({ length: 37 }, (_, i) => `proj-${i}`))], limits: [], waits: [], launchable: [NOW] };
  const time = (name, fn, n = 30) => { fn(); const xs = []; for (let i = 0; i < n; i++) { const t = process.hrtime.bigint(); fn(); xs.push(Number(process.hrtime.bigint() - t) / 1e6); } xs.sort((a, b) => a - b); console.log(`${inWindow} ${name.padEnd(12)} p50 ${xs[15].toFixed(2)} max ${xs[n - 1].toFixed(2)} ms`); };
  for (const [name, a] of Object.entries(args)) time(name, () => h.all(SQL[name], ...a));
  time("nextUp x37", () => { for (let i = 0; i < 37; i++) h.get(SQL.nextUp, `proj-${i}`, NOW); });
  time("ready", () => h.all(STATEMENTS.readyCounts));
  console.log(h.all("EXPLAIN QUERY PLAN " + SQL.failed, ...args.failed).map((r) => r.detail).join(" | "));
  fx.close();
}
