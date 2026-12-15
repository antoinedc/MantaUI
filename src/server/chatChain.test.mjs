import test from "node:test";
import assert from "node:assert/strict";
import { chatChainOf } from "./chatChain.mjs";

test("a chat's chain is its handoff chain plus its project chat's lineage, each session once, the session itself first", () => {
  const handoff = { chainOf: (sid) => (["a", "b"].includes(sid) ? ["a", "b"] : [sid]) };
  const topics = { live: { lineageOf: (sid) => (["a", "b", "c"].includes(sid) ? ["c", "a", "b"] : []) } };
  assert.deepEqual(chatChainOf("b", { handoff, topics }), ["b", "a", "c"], "a cleared predecessor (c) is in the chain of its handoff part");
  assert.deepEqual(chatChainOf("c", { handoff, topics }), ["c", "a", "b"]);
  assert.deepEqual(chatChainOf("other", { handoff, topics }), ["other"], "a session of no chat is its own chain");
});

test("a box whose topics are not built yet still gives the handoff chain; a built engine of the wrong shape is a loud mistake", () => {
  const handoff = { chainOf: (sid) => [sid, "next"] };
  assert.deepEqual(chatChainOf("x", { handoff }), ["x", "next"]);
  assert.deepEqual(chatChainOf("x", { handoff, topics: null }), ["x", "next"]);
  assert.throws(() => chatChainOf("x", { handoff, topics: {} }), /live\.lineageOf/);
  assert.throws(() => chatChainOf("x", { handoff, topics: { lineageOf: () => ["x"] } }), /live\.lineageOf/, "the read lives on .live, not on the wiring object itself");
});
