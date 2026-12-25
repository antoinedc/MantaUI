# Area log: own servers (owner: Tech Lead)

Spec `docs/superpowers/specs/2026-12-24-own-servers.md`; build decisions `2026-12-25-tech-review-own-servers.md` (it wins where they differ).

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-25 | #486 PR 1 "Safe to join" (with #674) | new feature | changes requested, round 1 | `2026-12-25-owner-review-own-servers-pr1.md`; built at 3e72dafa | @dev round 2 is running on @reviewer's list; it also needs changes 1, 2 and 6; on return @tech-lead |
| 2026-12-25 | #486 PR 2 "Tasks on one server" | new feature | specced | waits for PR 1 and the recorded M1 verdict; three additions in the PR 1 review, section 4 | after PR 1 |
| 2026-12-25 | #486 PR 3 choice, PR 4 screen | new feature | specced | PR 3 after 10 real tasks compared with the box | after PR 2 |

## Cause groups

| Cause | Count | Cases |
|---|---|---|
| A step that fails or is cut leaves the two sides disagreeing | 4 | cleanup dropped before Node starts; cleanup that fails when a download fails; uninstall during an update; credential replaced before the repair ends |
| A failure hidden from the person or the box | 2 | reason read from the wrong output; poll blocked by the update's preparation |
| Proven only on the prepared machine | 1 | libatomic missing on stock servers |
| Root trusts what it unpacked | 1 | archive owners kept |
