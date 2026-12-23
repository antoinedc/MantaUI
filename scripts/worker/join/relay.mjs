// A way in for the machines to a server that has no public port: a helper machine with a public HTTPS name, and this box dialling OUT to
// it. Each public connection is passed, byte for byte, over one of the WebSockets this box keeps open.
//
//   on the helper:  RELAY_KEY=… node relay.mjs <port>
//   on the box:     dial({ url, key, port })
import { createServer as httpServer } from "node:http";
import { connect, createServer } from "node:net";
import { pathToFileURL } from "node:url";
import WebSocket, { createWebSocketStream, WebSocketServer } from "ws";

const PATH = "/_relay";
const POOL = 24;

function serve(port, key) {
  const idle = [];
  const waiting = [];
  const wss = new WebSocketServer({ noServer: true });
  const own = httpServer().on("upgrade", (req, socket, head) => {
    if (req.headers["x-relay-key"] !== key) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const take = waiting.shift();
      if (take) return take(ws);
      idle.push(ws);
      ws.on("close", () => idle.includes(ws) && idle.splice(idle.indexOf(ws), 1));
    });
  });
  createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.once("data", (first) => {
      if (first.toString("latin1").startsWith(`GET ${PATH} `)) {
        socket.pause();
        socket.unshift(first);
        own.emit("connection", socket);
        return socket.resume();
      }
      socket.pause();
      const use = (ws) => {
        const stream = createWebSocketStream(ws);
        stream.on("error", () => socket.destroy());
        socket.on("close", () => stream.destroy());
        stream.on("close", () => socket.destroy());
        stream.write(first);
        socket.pipe(stream).pipe(socket);
      };
      idle.length ? use(idle.shift()) : waiting.push(use);
    });
  }).listen(port, "0.0.0.0");
}

/** Keeps `POOL` connections waiting at the helper. → { close }. */
export function dial({ url, key, port }) {
  let closed = false;
  const open = new Set();
  function one() {
    if (closed) return;
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}${PATH}`, { headers: { "x-relay-key": key } });
    open.add(ws);
    let used = false;
    const beat = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 15000);
    ws.once("message", (first) => {
      used = true;
      one(); // another takes its place in the pool
      const stream = createWebSocketStream(ws);
      const to = connect(port, "127.0.0.1");
      to.on("error", () => stream.destroy());
      stream.on("error", () => to.destroy());
      stream.on("close", () => to.destroy());
      to.on("close", () => stream.destroy());
      to.write(first);
      stream.pipe(to).pipe(stream);
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      clearInterval(beat);
      open.delete(ws);
      if (!used) setTimeout(one, 1000);
    });
  }
  for (let i = 0; i < POOL; i++) one();
  return {
    ready: () => [...open].filter((w) => w.readyState === WebSocket.OPEN).length,
    close() {
      closed = true;
      for (const ws of open) ws.terminate();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) serve(Number(process.argv[2]), process.env.RELAY_KEY);
