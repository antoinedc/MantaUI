// OpenCode V1 named tool exports. For a standalone copy, see INSTALL.md.
import { tool } from "@opencode-ai/plugin";
import { createTools } from "../opencode-plugins-v2/manta/tools/serve-page.ts";
import { call, serverUrl } from "../opencode-plugins-v2/manta/lib/server.ts";

const baseUrl = serverUrl(); // V1 resolves its target when the tools load.
const definitions = createTools((method, path, body) => call(method, path, body, baseUrl));
const z = tool.schema;

export const serve_page = tool({
  description: definitions.serve_page.description,
  args: {
    subdomain: z
      .string()
      .describe(
        "Subdomain for the page (e.g. 'preview', 'my-design'). " +
          "Must be 1-63 lowercase alphanumeric characters or hyphens, no " +
          "leading/trailing hyphens — it becomes a single URL path segment " +
          "under /pages/, so no dots, no slashes.",
      ),
    filePath: z
      .string()
      .describe(
        "Absolute path to the HTML file to serve (e.g. " +
          "'/tmp/preview/index.html'). The file will be copied into a " +
          "stable directory so it survives /tmp cleanup.",
      ),
    ttlHours: z
      .number()
      .optional()
      .describe(
        "Hours until the page auto-expires (default 24). " +
          "Set to a higher value for longer-lived pages, or 0 to disable expiry.",
      ),
  },
  execute: (args, context) => {
    const identity = context as typeof context & { callID?: string };
    return definitions.serve_page.execute(args, { ...context, callID: identity.callID });
  },
});

export const stop_page = tool({
  description: definitions.stop_page.description,
  args: {
    subdomain: z
      .string()
      .describe("The subdomain of the page to stop (e.g. 'preview')."),
  },
  execute: definitions.stop_page.execute,
});

export const list_pages = tool({
  description: definitions.list_pages.description,
  args: {},
  execute: definitions.list_pages.execute,
});
