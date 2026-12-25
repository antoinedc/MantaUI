// Run inside a workspace's walls (workspace.mjs, verb `probe`): proves that the cloud's metadata address, private addresses, root's
// home and the logins' folder are closed to a task. The network block is a systemd setting that "will have no effect" without eBPF
// in the kernel or the container manager, and nothing says so: only trying shows it. Exit status 0: every one is closed.
//
//   node probe.mjs <a file in root's home> <a file in the logins' folder> [an address a task may reach, …]
import { createSocket } from "node:dgram";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

/** Where a cloud hands out the server's own identity: never open to a task, also where it is the name server. */
export const METADATA = "169.254.169.254";

/** What is open, by exit status. */
export const OPEN = Object.freeze({
  10: "the cloud's metadata address can be reached",
  11: "private network addresses can be reached",
  12: "root's home can be read",
  13: "the logins' folder can be read",
  14: "the check itself could not send anything",
});

/** A datagram to `host` → "sent", or the error's code. The walls' filter answers EPERM to the sender. */
const send = (host) =>
  new Promise((resolve) => {
    const socket = createSocket("udp4");
    socket.send(Buffer.alloc(1), 9, host, (e) => {
      socket.close();
      resolve(e ? e.code : "sent");
    });
  });

const reads = (file) => readFile(file).then(() => true, () => false);

export async function probe(rootFile, loginFile, { datagram = send, readable = reads, allowed = [] } = {}) {
  // loopback is allowed: without this a server that can send nothing at all would pass
  if ((await datagram("127.0.0.1")) !== "sent") return 14;
  // only EPERM is the wall: "no route" or a timeout would say nothing about it
  if ((await datagram(METADATA)) !== "EPERM") return 10;
  // (a name server may be one of these, as under WSL: it is open on purpose)
  for (const host of ["10.255.255.254", "192.168.255.254"]) if (!allowed.includes(host) && (await datagram(host)) !== "EPERM") return 11;
  if (await readable(rootFile)) return 12;
  if (await readable(loginFile)) return 13;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await probe(process.argv[2], process.argv[3], { allowed: process.argv.slice(4) });
