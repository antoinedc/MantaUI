// The work-item tracker's seven tools (spec docs/superpowers/specs/2026-12-07-work-item-tracker.md §7.3). Thin registrars over
// POST /api/tracker/<op>: the box binds the caller from the live call (this session, message and call ids) and decides what it may do.
// Required properties come first (a strict-schema provider drops an optional property written before a required one).
import { FILING_RULE } from "../lib/filingRule.mjs";
import { call } from "../lib/server.ts";
import { arr, input, oneOf, str } from "../lib/schema.ts";
import { ASK_DESCRIPTION } from "./delegate.ts";
import type { ToolDef, ToolContext } from "../lib/types.ts";

const PRIORITIES = ["urgent", "high", "normal", "low"];
const STATES = ["open", "active", "done", "dropped"];
const SERIOUS = ["security", "privacy", "money", "data-loss"];

const send = (op: string, args: Record<string, unknown>, context: ToolContext) =>
  call("POST", `/api/tracker/${op}`, { ...args, sessionID: context.sessionID, messageID: context.messageID, callID: context.callID }).then((r) => JSON.stringify(r));

export const tools: ToolDef[] = [
  {
    name: "tracker_file",
    description: "File a piece of work you found but are not doing yourself: a bug, a gap, a follow-up, a check for later. " + FILING_RULE + " What the user asked to file is always filed. While your task works on an item an agent filed, this files nothing: what you send is kept as a line on that item and the answer says so (only `serious` files it). Give a short title and why it matters. The tracker sorts it; you do not choose its priority or labels, you may only suggest them. Filing the same thing again updates the existing item instead of making a second one. A project's chat, its tasks and its routines file in that project only: a problem found in another project is told to the user in one line, not filed. Only Manta's own conversation can file into any project by its id (project). A dated follow-up (notBefore) stays hidden until that date: use it instead of a routine for a one-off check. You can close items you filed and clear questions you asked (tracker_set); when the work is done, superseded or answered, close or clear them yourself: nothing else will.",
    input: input({
      title: str("What it is, in at most 120 characters."),
      why: str("Why it matters today and for whom, in at most 500 characters."),
      project: str("The project id; leave out for the project you are working in. Only Manta's own conversation can name another project: an id from agent_projects."),
      serious: oneOf(SERIOUS, "Only for a security, privacy, money or data-loss problem that can really happen today: name which, and say in why how it happens today. Never for a rare case or something that could happen later."),
      parent: str("An item this follows up (its id or #number)."),
      notBefore: str("YYYY-MM-DD: hide it and wake nothing until this date."),
      dedupeKey: str("A stable key so filing the same thing again updates one item (default: the title)."),
      suggestLabels: arr(str(), "Labels you think apply; only a suggestion."),
      suggestPriority: oneOf(PRIORITIES, "A priority you think applies; only a suggestion."),
      ask: str(ASK_DESCRIPTION),
    }, ["project", "serious", "parent", "notBefore", "dedupeKey", "suggestLabels", "suggestPriority", "ask"]),
    execute: (args, context) => send("file", args, context),
  },
  {
    name: "tracker_read",
    description: "Read the project's work items: one item with its recent events (give item), or a page of items (up to 50, newest change first). By default only open and active items; dated follow-ups stay hidden until their date unless includeHidden is true. Follow nextCursor for the next page.",
    input: input({
      item: str("One item's id (itm_…) or #number."),
      project: str("A project id (the user may read any; others read their own)."),
      state: arr(oneOf(STATES), "Which states to list; default open and active."),
      includeHidden: { type: "boolean", description: "Include dated follow-ups that are not due yet." },
      cursor: str("The nextCursor of the previous page."),
    }, ["item", "project", "state", "includeHidden", "cursor"]),
    execute: (args, context) => send("read", args, context),
  },
  {
    name: "tracker_suggest",
    description: "Suggest labels or a priority for an item, or add a note for whoever sorts it. This only suggests: it changes nothing by itself and wakes the sorter. Suggesting is not closing: you can close items you filed and clear questions you asked with tracker_set; when the work is done, superseded or answered, do it yourself, nothing else will.",
    input: input({
      item: str("The item's id (itm_…) or #number."),
      labels: arr(str(), "Labels you think apply."),
      priority: oneOf(PRIORITIES, "The priority you think applies."),
      note: str("Why, in at most 1000 characters."),
    }, ["labels", "priority", "note"]),
    execute: (args, context) => send("suggest", args, context),
  },
  {
    name: "tracker_comment",
    description: "Add a comment to an item (at most 1000 characters). A comment is not progress: it does not restart the item's clock.",
    input: input({
      item: str("The item's id (itm_…) or #number."),
      text: str("The comment."),
    }),
    execute: (args, context) => send("comment", args, context),
  },
  {
    name: "tracker_label",
    description: "Change an item's labels. A label means the item is waiting on something and starts the handler named for it. If you were started to handle a label, call this when you are done: give the item, a note saying what you did and found (the next person reads it), and next: the label that comes next, chosen from the allowed ones listed in your brief (or leave next out when nothing follows). Your own label is closed for you. Other callers may add and remove labels only where the project's rules allow it; Manta, leading a project's chat, may close (remove) any step of that project's items with a note saying why. Closing a label is not closing the item: you can close items you filed and clear questions you asked with tracker_set; when the work is done, superseded or answered, do it yourself, nothing else will.",
    input: input({
      item: str("The item's id (itm_…) or #number."),
      note: str("What you did and found, or why the labels change."),
      add: arr(str(), "Label names to add."),
      remove: arr(str(), "Label names to close."),
      next: str("The label that comes next; must be one your label allows."),
    }, ["add", "remove", "next"]),
    execute: (args, context) => send("label", args, context),
  },
  {
    name: "tracker_set",
    description: "Close items you filed and clear questions you asked. On an item you filed: state \"done\" when the work is done, state \"dropped\" (with a one-line reason) when it is superseded, or ask null to clear a question held on it. On an item you did not file: ask null clears only a question you asked yourself. When the work is done, superseded or answered, close or clear it yourself: nothing else will, and the user keeps seeing it until you do. Manta, leading a project's chat, may also set ANY item of that project to done, dropped or open (a one-line reason is required), on a turn the user typed or not: do it yourself when the user says the work is finished or cancelled, never ask the sorter. From a project's chat, its tasks and its routines nothing in another project can be changed and nothing moved into it (tell the user in one line). Manta can also place an item that has no project (in a project's chat: into that project only), or, in its own conversation, move an item to another project, with project (an id from agent_projects): the item keeps its history and links, gets the next number in the new project, and a moved event names the old project and number; its open steps are closed there and opened again in the new project when it has a step of the same name. A move is refused while a task is working on the item. Everything else (priority, owner, merging) is for the sorter and the user through Manta; suggest it with tracker_suggest instead. Holding an item with a question for the user (ask) is for them and for a task started for a label. When the user says to undo a question Manta settled for them (\"undo #9\"), call it with undoSettle true.",
    input: input({
      item: str("The item's id (itm_…) or #number. With project (a move), a #number is the number in this chat's project: use the id for an item of any other project."),
      priority: oneOf(PRIORITIES, "The priority."),
      owner: { type: ["string", "null"], description: "The owner's name, or null for none." },
      state: oneOf(["open", "done", "dropped"], "The state. You can set done or dropped on an item you filed; open is not yours to set. Manta leading the project's chat can set any of the three on that project's items."),
      reason: str("Required when dropping, and for Manta leading the project's chat on any state change: one line."),
      mergeInto: str("The older item this is the same work as (id or #number)."),
      project: str("Manta only: the project id (from agent_projects) to place an unplaced item in, or to move the item to."),
      undoSettle: { type: "boolean", description: "Only on the user's words (\"undo #9\"): undo a question Manta settled for them: the item is reopened and the original question is theirs again. Reverting a merge or deploy that went out is yours to do, then say so." },
      ask: { type: ["object", "null"], additionalProperties: false, required: ["reason", "text"], properties: { reason: { type: "string", enum: ["scope", "priority", "user-visible"] }, text: { type: "string", description: "ONE plain question sentence the user can answer on its own." }, options: { type: "array", minItems: 2, maxItems: 4, items: { type: "string", maxLength: 80 }, description: "When the answer is a pick: 2 to 4 short answers." }, recommended: { type: "string", maxLength: 80, description: "The option you recommend: exactly one of options." }, act: { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: { type: "string", enum: ["edit_code", "handoff", "merge", "deploy", "publish", "send_external", "delete_data", "spend", "settings", "agent_change", "close-item", "wait", "split", "product", "user-only"], description: "What going with your recommendation DOES: one of the settings' actions, close-item, wait, split, product (changes what users see or what the item promises) or user-only (only the user can do or know it)." }, regression: { type: "boolean", description: "True when it makes something that works today stop working." } }, description: "What going with your recommendation does, so a question the user's settings already answer is not put to them." } }, description: "Hold the item with a question for the user; null clears it: the user's answer, or yours for a question you asked or on an item you filed." },
    }, ["priority", "owner", "state", "reason", "mergeInto", "project", "ask", "undoSettle"]),
    execute: (args, context) => send("set", args, context),
  },
  {
    name: "tracker_duty",
    description: "Change who does one of a project's tracker duties, on the user's words only (\"let @tech-lead chase Ronda\", \"Dev takes the items marked X in this project\"). It changes this project alone, only to an agent that has a seat in it (it never seats anyone), or hands sorting or chasing back to Manta with agent \"manta\". Do not use it to guess: when the user didn't say, ask.",
    input: input({
      duty: oneOf(["sort", "chase", "handle"], "Which duty: sort new items, chase stuck ones, or handle one label."),
      agent: str("The agent's slug (from the roster), or \"manta\" to take sorting or chasing back."),
      label: str("For handle: the label's name."),
      project: str("The project id; leave out for the project of this chat. Another project only from Manta's own conversation."),
    }, ["label", "project"]),
    execute: (args, context) => send("duty", args, context),
  },
];
