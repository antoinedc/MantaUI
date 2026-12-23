// Used by box-update.sh. Drives an installed box over its own HTTP/WS surface, as a paired device (TOKEN: a pairing claim).
// usage: TOKEN=… node box-update-client.mjs <chat|pty|rpc> [channel] [json-args]
import { homedir } from "node:os";
const token = process.env.TOKEN;
const B = "http://127.0.0.1:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpc(ch, ...args) {
  const r = await fetch(`${B}/rpc/${encodeURIComponent(ch)}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ args }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${ch} ${r.status} ${t.slice(0, 300)}`);
  const v = JSON.parse(t);
  return v && typeof v === "object" && "result" in v ? v.result : v;
}
const what = process.argv[2];
if (what === "rpc") {
  const channel = process.argv[3];
  try {
    console.log(JSON.stringify(await rpc(channel, ...JSON.parse(process.argv[4] ?? "[]")) ?? null).slice(0, 600));
  } catch (e) {
    // The box's update restarts the server that is still answering this request, so a connection closed here is the
    // update at work (the app treats it so too). box-update.sh's after checks judge whether the update happened.
    if (channel !== "server:update-apply" || !["UND_ERR_SOCKET", "ECONNRESET"].includes(e?.cause?.code)) throw e;
    console.log(`${channel}: the server closed the connection before answering (${e.cause.code}): it is restarting`);
  }
}
if (what === "chat") {
  const p = await rpc("opencode:set-providers", { upsert: [{ id: "fake", name: "Fake", baseURL: "http://127.0.0.1:9100/v1", apiKey: "x", enabledModels: ["fake-1"] }] });
  if (p?.ok === false) throw new Error("set-providers " + JSON.stringify(p));
  await sleep(4000);
  const s = await rpc("opencode:create-ephemeral-session", { directory: homedir(), title: "t" });
  if (!s.sessionId) throw new Error("no session " + JSON.stringify(s));
  const t0 = Date.now();
  await rpc("opencode:prompt", { sessionId: s.sessionId, text: "ping", model: { providerID: "fake", modelID: "fake-1" } });
  let m = "";
  for (let i = 0; i < 120; i++) {
    m = JSON.stringify(await rpc("opencode:messages", s.sessionId));
    if (m.includes("PONG-251")) { console.log(`chat OK: answered in ${Date.now() - t0} ms`); process.exit(0); }
    await sleep(500);
  }
  console.log("chat FAIL", m.slice(0, 1500));
  process.exit(1);
}
if (what === "pty") {
  const ws = new WebSocket(`ws://127.0.0.1:8787/pty?session=t${process.pid}&cwd=${homedir()}&cols=80&rows=24&token=${token}`);
  ws.binaryType = "arraybuffer";
  let out = "";
  const done = (c, m) => { console.log(m); process.exit(c); };
  ws.onmessage = (e) => {
    out += typeof e.data === "string" ? e.data : Buffer.from(e.data).toString();
    if (/TERM-42-/.test(out) && /40 120/.test(out)) done(0, "terminal OK: shell ran a command and saw the resize to 40x120");
  };
  ws.onerror = () => done(1, "terminal FAIL: socket error");
  setTimeout(() => done(1, "terminal FAIL: " + JSON.stringify(out.slice(-500))), 25000);
  ws.onopen = async () => {
    await sleep(1500);
    ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
    await sleep(500);
    ws.send(JSON.stringify({ type: "data", data: "echo TERM-$((6*7))-; stty size\r" }));
  };
}
