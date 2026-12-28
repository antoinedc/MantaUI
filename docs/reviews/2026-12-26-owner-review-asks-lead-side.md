# Owner review: the lead's side of the ask record (hidden trial, brief 2)

VERDICT: **SIGNED OFF**. No blocking findings.
COMMIT: `51681e59`; diff read from `9634b93663` (24 files, every changed line).
CHECKED: 386 tests in the five related files re-run, all pass; made-up conversations through the real history read and live interpreter; a trial merge with part 3 (`ffe9387150`), where the ask, launch and question tests pass; a trial merge with `origin/main` (`eb3a4e8b`).
UNVERIFIED: the full suite, typecheck and the 25 real-engine checks (taken from the report); any real screen; part 3's two fixes, not yet on its branch.

## The four points
| | Result |
|---|---|
| 1 Empty list | The scope answers "no" from the config alone, before any session or store read. Instructions are byte-identical (tested), no note, no `ask` tool. Cost: one local request per reply in led chats, and the optional fields: about 990 characters in an ordinary chat and 1,380 in a led one (roughly 250 and 350 tokens at 4 characters each, under 1% of all Manta tool text). Nothing real. As with every scoped tool, a chat whose very first tool question fails keeps all tools; the box refuses `ask` there |
| 2 Filter | Only parts of the tool named `ask` go; messages are never removed, so paging and "load earlier" counts hold. Same rule for history, single-message reads, run summaries and live events. Another call in the same step, text, running state and turn end all still arrive. An `ask`-only message draws nothing in both apps, by the rule already used for step markers. Installed apps need no update: the filter is on the box |
| 3 Trial on | Only led chats of the listed projects and Manta's own chat. The brief and tool list don't read the ask store; a failed note reuses the last one. The note sits on the message being answered, so earlier bytes stay the same (tested over two replies) |
| 4 Seams | All four launch tools send `ask` and `now` as written, `tracker_file` sends `ask`, and all launch answers relay `askNote`, steers included. Part 3 reads the same names. Part 2 without part 3 ignores the fields |

## Notes (no action needed before merge)
- An `ask`-only turn whose last step is empty keeps a lone "duration · tokens" footer on the iPhone. Reproduced; needs a reply with no words at all. Cosmetic.
- If the box restarts during an `ask` call, its end arrives without a name and three unnamed live events go out. Neither app draws them, and a reload is clean.
- The note is new text whenever an ask changes, and stays in the history until compaction. Measure its size during the trial.

## Merge notes
- After part 1. Merges cleanly with part 3 as it stands; re-check once its fixes land.
- Two conflicts with main: the `agent_handoff` field list in `lead-plugin.test.mjs` (keep main's `onBox` and add `ask`, `now` last) and the app-contract inventory (regenerate it, don't hand-merge).
- Run the full check once after the merge. Single commit.
- **Turning the trial on or off:** open chats keep their instructions and tool list until they are compacted or the plugin reloads, while the note changes at once. Without a reload an open chat is told about a tool it doesn't have. So restart OpenCode when nothing is running, right after changing the list. Costs one prompt rewrite per open chat.

## Screen check: needed before turning the trial on, not before merging
On the box, one trial project, on desktop, web and iPhone:
1. Ask for something that starts a task. Expect the usual reply and task card, no "Used ask", no gap or empty bubble, and "working" ending normally.
2. Watch it live, then reload, then "load earlier". The three views match, and step counts don't include the hidden call.
3. Put the iPhone in the background mid-reply and come back.
4. Ask something that makes Manta show a question card. The card appears at once and can be answered.
5. Open a chat outside the trial: Manta has no `ask` tool there.
