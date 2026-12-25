import { test } from "node:test";
import assert from "node:assert/strict";
import { probe } from "./probe.mjs";

/** A server whose walls work: loopback sends, everything else is refused by the filter, neither file can be read. */
const walled = { datagram: async (host) => (host === "127.0.0.1" ? "sent" : "EPERM"), readable: async () => false };
const run = (over) => probe("/root/marker", "/run/manta-login/marker", { ...walled, ...over });

test("closed everywhere passes; each thing left open fails with its own status", async () => {
  assert.equal(await run(), 0);
  const open = (target, answer = "sent") => ({ datagram: async (host) => (host === target ? answer : walled.datagram(host)) });
  assert.equal(await run(open("169.254.169.254")), 10);
  assert.equal(await run(open("10.255.255.254")), 11);
  assert.equal(await run(open("192.168.255.254")), 11);
  assert.equal(await run({ readable: async (f) => f === "/root/marker" }), 12);
  assert.equal(await run({ readable: async (f) => f === "/run/manta-login/marker" }), 13);
});

test("a private address a task may reach, such as a name server, is not counted as open", async () => {
  const open = { datagram: async (host) => (host === "10.255.255.254" ? "sent" : walled.datagram(host)) };
  assert.equal(await run({ ...open, allowed: ["10.255.255.254"] }), 0);
  assert.equal(await run({ ...open, allowed: ["192.0.2.53"] }), 11);
});

test("only the filter's own refusal proves the wall", async () => {
  for (const answer of ["ENETUNREACH", "EHOSTUNREACH", "sent"]) assert.equal(await run({ datagram: async (h) => (h === "127.0.0.1" ? "sent" : answer) }), 10, answer);
  assert.equal(await run({ datagram: async () => "EPERM" }), 14);
});
