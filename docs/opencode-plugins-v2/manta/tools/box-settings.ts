// V2-only tools (no V1 twin): `research_source` and `secret_share`. Thin registrars over POST /api/agents/research-source and
// /api/agents/secret-share (src/server/chatSettings.mjs): the box checks that the call is Manta's own in a chat it leads, applies the
// user's "change Manta's settings" setting (never → refused, ask → a card) and keeps the store's rules. A refusal comes back as a
// sentence. Neither ever carries a secret's value: there is no tool to read, set or delete secrets here.

import { call } from "../lib/server.ts";
import { arr, bool, input, oneOf, posInt, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

const mapOf = (description: string): Record<string, unknown> => ({ type: "object", additionalProperties: { type: "string" }, description });

async function run(path: string, context: any, args: Record<string, unknown>): Promise<string> {
  let res: any;
  try {
    res = await call("POST", path, { sessionID: context.sessionID, messageID: context.messageID, callID: context.callID, input: args });
  } catch (e: any) {
    return `Not done: ${e?.message ?? e}`;
  }
  return res?.ok === true ? res.message : `Not done: ${res?.error ?? "the call was refused"}`;
}

export const tools: ToolDef[] = [
  {
    name: "research_source",
    description: [
      "Manage ONE research source of the box (Settings → Research sources), only in a chat you lead. In a project's chat a change works only in answer to a message the user typed, since sources are shared by every project.",
      "list shows every source in priority order; test runs a saved one; add, update and remove change one source and leave the others alone.",
      "A source of the user's is either a command (a program run on this box) or a url. A credential is never written here: use {secret:NAME} in a header or env value, naming a SHARED secret (secret_share makes a project's one shared). Built-in sources can be turned on or off and moved, never removed.",
      "add and update answer with a test of the source. Call it directly; don't ask first in words: the user approves on a card when their settings require it.",
    ].join(" "),
    // optional keys LAST: an optional key before a required one is silently dropped by strict tool schemas
    input: input(
      {
        action: oneOf(["list", "add", "update", "remove", "test"], "What to do."),
        id: str("The source's id (every action but list): lowercase letters, digits and dashes, at most 30."),
        name: str("A short display name, at most 60 characters. Required to add."),
        description: str("One line, at most 300 characters: what the source is and what queries suit it. Required to add."),
        private: bool("Default true. False only if the user says the source is public."),
        enabled: bool("Whether agents search it. Default true."),
        command: arr(str(), 'A program and its arguments, run without a shell, e.g. ["wiki-search","{query}","--limit","15"]; {query} exactly once as a whole word. Give command or url.'),
        url: str('A literal https address with {query} as the whole value of one query parameter, e.g. "https://search.example.com/api?q={query}".'),
        headers: mapOf("A url source only; the whole set (an empty one clears it). A credential header holds only a reference: Authorization: Bearer {secret:NAME}."),
        env: mapOf("A command source only; the whole set (an empty one clears it). A credential variable holds only a reference: {secret:NAME}."),
        position: posInt("Its place in the priority order, from 1. Default: the end for a new source, unchanged otherwise."),
      },
      ["id", "name", "description", "private", "enabled", "command", "url", "headers", "env", "position"],
    ),
    execute: (args, context) => run("/api/agents/research-source", context, args),
  },
  {
    name: "secret_share",
    description: [
      "Make a project's or a conversation's secret SHARED, so every chat, agent and research source on this box can use it. Only in a chat you lead, when the user asks. In a project's chat only in answer to a message the user typed.",
      "It moves the secret: same value and hint, the narrower copy gone. It never overwrites a shared secret of the same name. You never see the value, and no tool sets or deletes secrets.",
    ].join(" "),
    // `project` is optional and LAST
    input: input({ name: str("The secret's name, as secrets_list shows it."), project: str("The project whose secret it is; needed when several projects hold the name.") }, ["project"]),
    execute: (args, context) => run("/api/agents/secret-share", context, args),
  },
];
