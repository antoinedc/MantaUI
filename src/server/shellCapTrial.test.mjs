// The shell-output cap trial's assignment (src/server/shellCapTrial.mjs; token savings 6, spec docs/superpowers/specs/2026-12-16-token-savings-wave1.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { shellCapArmOf } from "./shellCapTrial.mjs";

test("the arm is the parity of the first byte of the id's SHA-256: even = on, odd = off (worked examples from an independent sha256sum)", () => {
  // printf %s ses_a | sha256sum -> 1a… (0x1a = 26, even); ses_b -> e9… (233, odd); ses_c -> fd… (253, odd); ses_d -> 3b… (59, odd)
  assert.equal(shellCapArmOf("ses_a"), "on");
  assert.equal(shellCapArmOf("ses_b"), "off");
  assert.equal(shellCapArmOf("ses_c"), "off");
  assert.equal(shellCapArmOf("ses_d"), "off");
  assert.equal(shellCapArmOf("ses_0123456789abcdef0123456789abcdef"), "on"); // 0x84 = 132
});

test("the same id always gets the same arm, and about half of the ids are on", () => {
  assert.equal(shellCapArmOf("ses_a"), shellCapArmOf("ses_a"));
  const arms = Array.from({ length: 1000 }, (_, i) => shellCapArmOf(`ses_${i.toString(16).padStart(32, "0")}`));
  assert.equal(arms.filter((a) => a === "on").length, 509, "509 of these 1000 ids (computed independently)");
});
