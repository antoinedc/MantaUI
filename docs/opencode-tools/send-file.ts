// OpenCode V1 named tool exports. For a standalone copy, see INSTALL.md.
import { tool } from "@opencode-ai/plugin";
import { createTools } from "../opencode-plugins-v2/manta/tools/send-file.ts";
import { call, serverUrl } from "../opencode-plugins-v2/manta/lib/server.ts";

const baseUrl = serverUrl(); // V1 resolves its target when the tools load.
const definitions = createTools((method, path, body) => call(method, path, body, baseUrl));
const z = tool.schema;

export const send_file = tool({
  description: definitions.send_file.description,
  args: {
    path: z
      .string()
      .describe(
        "Absolute path to the file to send (e.g. '/tmp/export.csv'). Must be a " +
          "regular file that exists on this box. The basename is used as the " +
          "artifact name the user sees.",
      ),
    ttlHours: z
      .number()
      .optional()
      .describe(
        "Hours until the artifact expires (default 168 = 7 days). " +
          "Set to a higher value for longer-lived artifacts, or 0 to disable expiry.",
      ),
    notify: z
      .boolean()
      .optional()
      .describe(
        "Pop an 'AI sent you a file' notification on the user's devices. " +
          "Default false. Set true ONLY when the user explicitly asked for this " +
          "file in this conversation (e.g. 'send me the CSV'). Never for files " +
          "you decided to produce yourself.",
      ),
  },
  execute: (args, context) => {
    const identity = context as typeof context & { callID?: string };
    return definitions.send_file.execute(args, { ...context, callID: identity.callID });
  },
});
