// Who may do what to an item (spec §7.4). The caller kind comes from how the box verified the call, never from an agent's name or a
// model's claim. Pure.
//
//   you     the user, or the lead acting on the user's words in a chat that is led, on a turn answering a person's message
//   duty    a job the tracker's dispatcher started, with rights for that one item only
//   lead    the lead of a chat that is led, on a turn nobody typed (a task's result, a scheduled prompt): the user's own delegate in ITS project
//           only. It settles that project's items (done / dropped / reopened with a reason, a step closed with a note) as itself, never as "you";
//           priority, owner, merging and duties stay the sorter's and the user's. It also files into ANY project and moves or places an item
//           in ANY project (an item of another project by its id). On a turn a person typed it is "you".
//   filer   any other job, routine run or agent conversation: it can file, suggest and read; on an item it filed, also close it
//           and clear its holds (OWN_ITEM_ACTIONS; a duty caller likewise, and it may clear a hold it placed)
//   sorter  the batch that sorts new items (applied by the box from the model's JSON, not through a tool)
//   chaser  the batch that chases stalled items (same)
//   system  the box itself (a link rule, a boot repair)

export const CALLER_KINDS = Object.freeze(["you", "lead", "duty", "filer", "sorter", "chaser", "system"]);

const TABLE = {
  you: ["file", "read", "suggest", "comment", "label-add", "label-remove", "set-priority", "set-owner", "set-state", "set-project", "set-duty", "merge", "drop", "ask", "ask-clear", "undo-settle"],
  lead: ["file", "read", "suggest", "label-remove", "set-state", "drop", "set-project"],
  sorter: ["read", "comment", "label-add", "label-remove", "set-priority", "set-owner", "set-state", "merge", "drop", "ask"],
  chaser: ["read", "suggest", "comment", "ask"],
  duty: ["file", "read", "suggest", "comment", "label-remove", "label-next", "ask"],
  filer: ["file", "read", "suggest"],
  system: ["label-add", "label-remove"],
};

export const can = (callerKind, action) => TABLE[callerKind]?.includes(action) === true;

// What a filer or a handler may do on top of its table, on an item it filed (close it: done / dropped; clear a hold) or a hold it placed
// (clear that hold). Whether the item or the hold IS the caller's is the engine's check, from the verified agent identity the filer record
// and the hold's event store; this only says which actions that check can open.
export const OWN_ITEM_ACTIONS = Object.freeze(["set-state", "drop", "ask-clear"]);
export const canOnOwnItem = (callerKind, action) => (callerKind === "filer" || callerKind === "duty" || callerKind === "lead") && OWN_ITEM_ACTIONS.includes(action);

/** The refusal sentence of an action the caller's kind may never take (it says what to do instead). */
export const WHY_NOT = Object.freeze({
  "label-add": "Only the user or the box's sorter can add a label. Suggest it with tracker_suggest, or name the next one in tracker_label's next",
  "label-remove": "Only the user, the box's sorter or the handler of that label can close it",
  "label-next": "Only the handler of a label can name what comes next",
  comment: "A filer can file and suggest, not comment. Put it in tracker_suggest's note",
  suggest: "This caller can't suggest",
  "set-priority": "Priority, owner and state are set by the sorter or the user. Suggest a priority with tracker_suggest",
  "set-owner": "Priority, owner and state are set by the sorter or the user. Suggest it with tracker_suggest",
  "set-state": "Priority, owner and state are set by the sorter or the user. Suggest it with tracker_suggest",
  "set-project": "Only the user or Manta can place or move an item to a project",
  merge: "Only the sorter or the user can merge items",
  drop: "Only the sorter or the user can drop an item",
  ask: "This caller can't ask the user",
  "set-duty": "Only the user, through Manta, can change who does a project's sorting, chasing or label handling",
  "ask-clear": "Only the user can answer or clear a question the tracker holds",
  "undo-settle": "Only the user, in words, can undo a question Manta settled for them",
  file: "This caller can't file items",
  read: "This caller can't read items",
});
