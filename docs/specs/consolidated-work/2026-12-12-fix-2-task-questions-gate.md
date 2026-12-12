# Fix 2 corpus gate: task questions retired by the sweep (2026-12-12)

Plan: `2026-12-12-fix-design-waiting-topic-and-needs-you.md` (Fix 2), on branch `envie-waiting-topic-unclear-floo`.

Run: `node scripts/task-questions-gate.mjs <scratch>` on COPIES of the live box's `.questions.json` and `delegate-jobs.json` (copied on 12 Dec 2026; the live files were only read).
The real sweep ran; the gate's task / opencode fakes refuse any call that would reach a task, so nothing was sent. Question text is left out (public repo).

| question | asked (h ago) | its task exists | before | after | why |
|---|---|---|---|---|---|
| `tq_685e6f886d4a2e20` | 168.5 | yes | dismissed | (pruned) |  |
| `tq_46386c61d53fef03` | 164.1 | no | answered | answered |  |
| `tq_ead6045df8f3778d` | 163.8 | no | answered | answered |  |
| `tq_7e4c00a3329ed0ac` | 160.6 | no | answered | answered |  |
| `tq_8d4c50afb8680309` | 118.0 | no | answered | answered |  |
| `tq_c6c63eab0e22ca7f` | 96.8 | no | dismissed | dismissed |  |
| `tq_083c99f72ef44b51` | 96.4 | no | dismissed | dismissed |  |
| `tq_c2ae3a751418655a` | 66.8 | no | dismissed | dismissed |  |
| `tq_4e0c75c96561d0da` | 53.8 | no | answered | answered |  |
| `tq_30c0b89017c0dd71` | 46.1 | no | dismissed | dismissed |  |
| `tq_00654da6510106f4` | 20.3 | no | open | lapsed | Its task no longer exists |
| `tq_cf3d70f93a4a37fd` | 19.8 | no | open | lapsed | Its task no longer exists |
| `tq_6ba09b24bcc02450` | 19.6 | no | open | lapsed | Its task no longer exists |
| `tq_4627921ebe247592` | 15.5 | no | open | lapsed | Its task no longer exists |
| `tq_3e90db650fd0d957` | 5.7 | no | open | lapsed | Its task no longer exists |

open before: 5, open after: 0, questions changed: 6, hints: 5.

- The 5 questions that were `open` (their tasks are absent from the jobs store) lapse; the Needs-you list of open questions goes from 5 to 0.
- The 10 answered / dismissed ones keep their state. One of them (`tq_685e6f88…`, dismissed 168.5 h ago) is dropped from the file: the existing 7-day prune that runs on every write of the store, not a state change made by this fix (it would go on the next capture anyway).
- A question whose task still exists is not touched (none of the open ones was in that case today; covered by a unit test).
