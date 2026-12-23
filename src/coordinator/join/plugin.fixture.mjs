// Test fixture for seam.test.mjs: a plugin that notes what the process tells it.
import { appendFileSync } from "node:fs";

export function createPlugin({ config }) {
  const note = (o) => appendFileSync(config.notes, `${JSON.stringify(o)}\n`);
  return {
    result: async ({ key }) => (note({ result: key }), { note: "its machine is kept" }),
    remove: async (key) => (note({ remove: key }), { note: "still kept" }),
  };
}
