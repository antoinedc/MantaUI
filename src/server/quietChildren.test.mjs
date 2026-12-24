import { test } from "node:test";
import assert from "node:assert/strict";
import { startQuietChildren } from "./quietChildren.mjs";

const until = async (what) => {
  for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 5));
};

test("every task session on the box is marked once; a failed pass is tried again for the rest, then it stops", async () => {
  const jobs = [
    { childSessionID: "ses_a", parentSessionID: "ses_p" },
    { childSessionID: "ses_b", parentSessionID: "ses_p" },
    { childSessionID: "ses_b", parentSessionID: "ses_p" },
    { parentSessionID: "ses_p" },
    { childSessionID: "ses_root" },
    { childSessionID: "ses_m", parentSessionID: "ses_p", place: { on: "machine" } },
  ];
  const calls = [];
  let down = true;
  let loads = 0;
  const p = startQuietChildren({
    loadJobs: async () => (loads++, jobs),
    quiet: async (id) => {
      calls.push(id);
      if (id === "ses_b" && down) {
        down = false;
        throw new Error("opencode not up");
      }
      return "marked";
    },
    intervalMs: 10,
    log: () => {},
  });
  await until(() => loads >= 2 && calls.length >= 3);
  await new Promise((r) => setTimeout(r, 60));
  p.stop();
  assert.deepEqual(calls, ["ses_a", "ses_b", "ses_b"]);
  assert.equal(loads, 2);
});
