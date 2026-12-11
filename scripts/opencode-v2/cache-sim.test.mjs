// The cache simulation the topic-tools probe gates on (cache-sim.mjs): it must tell an append-only conversation from one whose history was edited.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { simulate } from "./cache-sim.mjs";

const CC = { type: "ephemeral" };
const text = (t, cc = false) => ({ type: "text", text: t, ...(cc ? { cache_control: CC } : {}) });
const msg = (role, t, cc = false) => ({ role, content: [text(t, cc)] });
/** OpenCode's policy: the system block and the NEWEST message carry the breakpoint. */
const body = (...messages) => ({
  system: [text("system prompt ".repeat(20), true)],
  messages: messages.map((m, i) => (i === messages.length - 1 ? { ...m, content: [{ ...m.content[0], cache_control: CC }] } : m)),
});

describe("cache simulation", () => {
  test("an append-only conversation reads, at each request, everything the request before it wrote", () => {
    const a = [msg("user", "first question ".repeat(10))];
    const b = [...a, msg("assistant", "answer ".repeat(10)), msg("user", "second question ".repeat(10))];
    const c = [...b, msg("assistant", "another ".repeat(10)), msg("user", "third question ".repeat(10))];
    const rows = simulate([body(...a), body(...b), body(...c)]);
    assert.equal(rows[0].read, 0);
    assert.ok(rows[1].read >= rows[0].wroteTo && rows[2].read >= rows[1].wroteTo);
    assert.ok(rows[1].written < rows[1].total / 2, "only the new turn is written");
  });

  test("editing a message the earlier request already sent makes the next request re-write everything after the system prompt", () => {
    const a = [msg("user", "first question ".repeat(10))];
    const edited = [msg("user", "[note] first question ".repeat(10)), msg("assistant", "answer ".repeat(10)), msg("user", "second question ".repeat(10))];
    const rows = simulate([body(...a), body(...edited)]);
    assert.ok(rows[1].read < rows[0].wroteTo, "the first request's entry no longer matches");
    assert.ok(rows[1].read > 0, "only the system prompt is still read");
  });
});
