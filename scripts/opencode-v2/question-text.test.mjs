// The manta plugin replaces the description of OpenCode's built-in `question` tool, and nothing else of it (that it reaches the model's request
// is proven on the real binary by question-capture.e2e.mjs).

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, pluginCtx } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("9a9a".repeat(8));
after(() => tree.cleanup());
const pluginDef = (await imp("index.mjs")).default;

test("the built-in question tool gets Manta's description; its input and behaviour stay", async () => {
  const execute = async () => "asked";
  const input = { type: "object" };
  const builtin = { description: "Gather user preferences; decisions on implementation choices.", input, execute };
  const ctx = pluginCtx();
  ctx.tool.transform = async (cb) => cb({ add() {}, update: (name, fn) => name === "question" && fn(builtin) });
  await pluginDef.setup(ctx);
  assert.match(builtin.description, /^Ask the user a question\. Ask only about what users of the product see, money, data loss, security or privacy/);
  assert.match(builtin.description, /Decide everything else yourself/);
  assert.doesNotMatch(builtin.description, /implementation choices/);
  assert.equal(builtin.input, input);
  assert.equal(builtin.execute, execute);
});
