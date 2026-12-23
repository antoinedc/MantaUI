# Area log: request tracking (owner: tech-lead)

An earlier version of this file, with the #40 rows, is on the unmerged branch `40-dual-attachment-owner-review` (`09608ffed`). Keep both sets of rows when merging.

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-21 | #83 chats over 20 requests stop | a size limit stops the whole chat | sign-off withdrawn 2026-12-23, replaced by #294 | `ad1a7c898` (not merged, conflicts with main) | nobody: don't merge |
| 2026-12-23 | #294 same failure, 7 chats, 949 unread messages | a size limit stops the whole chat | specced | `2026-12-23-fix-design-request-cap.md`; evidence `evidence/request-cap-2026-12-23/` | lead launches the @dev brief; on return @tech-lead owner review |

## Cause groups

- **A limit on one question to the model stops the whole chat** (3 limits: requests, clarifications, 64 KB). #83: narrow (one limit, and it matched old messages to later requests). #294: general.
  Review rule: when a fix unblocks a queue, replay the real backlog, not only the next new message.
- **Questions to the model given up after five tries** (about 3 in 10; timeouts and quotes that don't match). Filed, not triaged.
