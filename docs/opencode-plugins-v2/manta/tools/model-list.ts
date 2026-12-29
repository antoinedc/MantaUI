// V2 twin of docs/opencode-tools/model-list.ts → model_list. Read-only: GETs /api/model-list, where src/server/modelChoice.mjs
// writes one line per model the user left ticked.

import { call } from "../lib/server.ts";
import { noInput } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "model_list",
    description:
      "The models you can use, one per line: strength, context size, list price, inputs, effort levels, what it is good for, and whether it can run now. Read this to choose a model for what the work is.",
    input: noInput(),
    async execute() {
      return (await call("GET", "/api/model-list")).text;
    },
  },
];
