import { call } from "../lib/server.ts";
import { arr, input, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "request_context",
    description: "Read fresh scoped human source spans, request revisions, attempts and durable evidence (code versions and reports). Optional before a dispatch: the server attaches work to a request itself and never holds a launch for tracking. Follow nextCursor with cursor until exhausted; partial means omitted, not absent. A stale cursor requires restarting from the first page. Use only issued IDs. A bound child sees only its own inputs. This read does not launch or authorize work.",
    input: input({ cursor: str("The nextCursor from the preceding scoped context page; omit for a fresh read.") }, ["cursor"]),
    async execute(args, context) {
      return JSON.stringify(await call("GET", `/api/requests/context?${new URLSearchParams({ sessionID: context.sessionID, messageID: context.messageID ?? "", callID: context.callID ?? "", ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}) })}`));
    },
  },
  {
    name: "request_report",
    description: "Write down what you found or did on a request, in your own words, so it is kept with the request. Free text, optionally a short label you choose, optionally the code version it is about and earlier reports it refers to (IDs from request_context). Tracked work reports on its own request; Manta's lead names the request by requestId. The server records it with the facts it can check itself and reads nothing into the label. This grants no permission and changes nothing else.",
    input: input({
      text: str("What you want recorded, at most 8 KiB."),
      label: str("Optional short label in your own words, at most 40 characters."),
      requestId: str("The request to report on. Required for Manta's lead; tracked work always reports on its own request."),
      codeVersionId: str("Optional ID of a code version of this request from request_context that the report is about."),
      refersTo: arr(str(), "Optional IDs of earlier reports of this request that this one refers to (at most 10)."),
    }, ["label", "requestId", "codeVersionId", "refersTo"]),
    async execute(args, context) {
      return JSON.stringify(await call("POST", "/api/requests/report", { ...args, sessionID: context.sessionID, messageID: context.messageID, callID: context.callID }));
    },
  },
];
