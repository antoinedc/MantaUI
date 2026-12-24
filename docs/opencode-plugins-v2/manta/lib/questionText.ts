// The description of OpenCode's built-in `question` tool, replaced for every session: the built-in text invites asking about implementation
// choices, and on a Manta box a question is a card the user has to answer. Only the description changes; input and behaviour stay OpenCode's.

export const QUESTION_DESCRIPTION = [
  "Ask the user a question. Ask only about what users of the product see, money, data loss, security or privacy, a promise or limit the user set, or what only the user can do or know.",
  "Decide everything else yourself (how something is built, tested, reviewed or ordered): take the recommendation on record, else the reversible option; if it is costly to reverse, hand it to the teammate who owns technical design; write the choice on the work item.",
  "",
  "Usage notes:",
  '- A "Type your own answer" option is added automatically; don\'t include a separate option for free form answers',
  "- Set `multiple: true` to allow selecting more than one option",
  '- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label',
].join("\n");

/** For a tool editor's `update("question", …)`. */
export function describeQuestionTool(tool: { description: string }): void {
  tool.description = QUESTION_DESCRIPTION;
}
