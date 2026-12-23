import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRules, edgeRules, rotate } from "./edge.mjs";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";

const machine = async (f) => f.client.createVm({ slug: "a", tls: { rules: edgeRules({ token: "tok-1" }) } });

test("the login is added to POST /v1/messages on api.anthropic.com and nowhere else", () => {
  assert.deepEqual(edgeRules({ token: "tok-1" }), [
    { action: "allow", domain: "api.anthropic.com", source: {}, destination: { public: true }, match: { method: ["POST"], path: { exact: "/v1/messages" } }, transform: [{ headers: { authorization: "Bearer tok-1" } }] },
  ]);
});

test("a login that is empty or could add a header of its own is refused", () => {
  for (const token of ["", undefined, "a\r\nx-evil: 1"]) assert.throws(() => edgeRules({ token }), /no usable model login/);
});

test("rules are read back by header name, and a machine without its rule fails loudly", async () => {
  const f = createFakeFreestyle();
  const vm = await machine(f);
  await checkRules(f.client, vm.id);
  f.rules.clear();
  await assert.rejects(checkRules(f.client, vm.id), /no login rule for api\.anthropic\.com/);
});

test("a rule read back without the path limit or the header is refused", async () => {
  for (const damage of [(r) => delete r.match, (r) => (r.transform = [{ headers: { "x-other": "v" } }]), (r) => (r.match.path.exact = "/v1")]) {
    const f = createFakeFreestyle();
    const vm = await machine(f);
    damage([...f.rules.values()][0]);
    await assert.rejects(checkRules(f.client, vm.id), /not the one asked for/);
  }
});

test("a refreshed token replaces the machine's rule in place", async () => {
  const f = createFakeFreestyle();
  const vm = await machine(f);
  const before = [...f.rules.keys()];
  await rotate(f.client, vm.id, { token: "tok-2" });
  assert.deepEqual([...f.rules.keys()], before);
  const [rule] = f.rules.values();
  assert.equal(rule.transform[0].headers.authorization, "Bearer tok-2");
  assert.deepEqual(rule.source, { vmId: vm.id });
});

test("rotating on a machine with no rule fails instead of adding one", async () => {
  const f = createFakeFreestyle();
  const vm = await f.client.createVm({ slug: "b" });
  await assert.rejects(rotate(f.client, vm.id, { token: "tok-2" }), /no login rule/);
  assert.equal(f.rules.size, 0);
});
