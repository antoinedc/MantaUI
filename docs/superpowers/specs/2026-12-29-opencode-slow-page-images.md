# Why OpenCode became slow at 17:20 on 29 Dec 2026

Read at `b1a60bc2`. Times are CET. **P** = measured, **I** = inferred. Read-only; nothing on the box was restarted, attached to or changed.

**Verdict: the trigger isn't Manta's.** Two chats in the `chevigne` project ran groups of subagents that read scanned pages. OpenCode keeps each page image as base64 text inside the conversation and handles that history again at every step, on the one thread that also answers every other request. Manta's sign-in add-on adds a smaller share on the same thread; about half of that share only feeds a diagnostics log and can go.

**Confidence:** trigger, high. Exact split of the CPU between OpenCode and Manta, not measured. Second phase (disk waits), medium.

## Evidence
| Time | Images and text stored (MB) | History behind the steps (GB) | OpenCode CPU | OpenCode memory | event-pump p50 |
|---|---|---|---|---|---|
| 12:00-17:20, per 20 min | 2-16 | 0.18-0.75 | 33-53% | 1.8-2.0 GB | 7-26 ms |
| 17:20 | 219 | 2.6 | 62% | 2.4 GB | 74 ms |
| 17:40 | 149 | 6.3 | 96% | 4.2 GB | 2,067 ms |
| 18:00 | 87 | 8.1 | 95% | 3.6 GB | 957 ms |
| 19:00 | 82 | 1.3 | 73% | 2.3 GB | 121 ms |
| 20:40 | 73 | 2.5 | 24% | 4.6 GB | 33,758 ms |
| 22:00 (after the restarts) | 206 | 4.9 | 79% | 1.7 GB | 825 ms |
| 22:40 | 15 | 0.75 | 40% | 1.1 GB | 57 ms |

"History behind the steps" = for each assistant step, the bytes already stored in its conversation, summed. It is an upper bound on what OpenCode reloads or sends: it may leave images out of a request, and Anthropic limits request size. CPU is derived from the stall recorder's rounded cumulative figure, so about ±5 points.

- **P** 13 subagents started 17:27-17:31. Their conversations hold 8-90 MB each; the later ones up to 127 MB. An ordinary one holds 1-5 MB. OpenCode's memory was 1.8 GB at 17:26 and 4.1 GB at 17:36.
- **P** Since 17:00, 64 conversations under those two chats stored 2.5 GB. The largest single message is 16 MB.
- **P** Memory swings between 2.5 and 5.7 GB within minutes: large data loaded and thrown away, not a steady climb.
- **P** The write-ahead file doubled (562 to 1,108 MB) between 18:18 and 18:48. The history file, flat at 17.5 GB until about 21:50, grew to 18.3 GB by 23:45.

**Why the restart only partly helped (P).** It cleared the memory (4.6 to 1.7 GB), but new photo subagents ran at 21:43-22:16, 22:19-22:30 and 23:04-23:35. In the quiet gap at 22:40 the box was fast again.

**Second phase, 19:40-21:20 (I).** CPU fell to 24-37% while OpenCode was blocked on disk in 40-70% of the recorder's dumps (6-34% in the hours before 17:20). Nine conversations with messages of 8-15 MB held memory at 4.6 GB, swap was full and 2.9 GB was available. Less room to cache a 17.5 GB history file means more disk reads.

## Other explanations
| Idea | Verdict |
|---|---|
| Number of requests | Ruled out as the trigger: fast at 1,000 a minute, slow at 74 |
| Leak that grows with uptime | Ruled out: fast for 40 h, fast again at 19:00 in the same process, slow within an hour of a restart |
| Swap | Not the trigger: swap was as full on 25 Dec with health checks at 3-5 ms median. Worsens phase two |
| Audit pilot's Postgres | Not the trigger: it was blocked on disk as often before 17:20. Likely worsens phase two |
| history-archive | A victim: its median delete went from about 0.09 s to 1.5 s |

**Earlier episodes are different.** 22 Dec 21:00-23:00 and 24 Dec 11:00-13:00 were also slow, but the messages still stored from then total 44 and 28 MB, like normal hours. (Deleted or archived conversations would not show.) 24 Dec had heavy swapping. Not diagnosed.

**One mismatch.** 23:40 was slow (368 ms) with little image history. OpenCode had restarted at 23:42 and the main disk was nearly full. Not explained further.

## Manta's share
For every Anthropic request the add-on `manta-claude-max` parses and rebuilds the full body (needed), then parses, serialises and hashes it again for `request-fingerprints.jsonl` (diagnostics). All 991 requests of the 14 large conversations checked went through it.

| Body, synthetic images, Node on this box | Rewrite | Diagnostics |
|---|---|---|
| 1 MB | 6 ms | 10 ms |
| 10 MB | 75 ms | 102 ms |
| 30 MB | 296 ms | 418 ms |

17:40-18:40 had 20.7 GB of history behind its steps. At 24 ms per MB that is at most about 14% of a core, of which diagnostics 8 points. OpenCode's CPU rose about 48 points. So Manta's part is at most roughly a third and the removable part at most a sixth. OpenCode runs on Bun, not Node, so real figures will differ.

## Options
| Option | Verdict |
|---|---|
| Skip the diagnostics analysis for very large requests | **Chosen.** Small, safe; does not cure the slowdown |
| Run fewer photo subagents at once, with fewer pages each | **Most effective today**, no code. The project's choice |
| Manta shrinks or removes images already read | Rejected here: changes what the model sees and breaks prompt caching. Needs the user's approval |
| OpenCode stores images outside the message | The real cure, upstream. Not checked whether a newer version does |
| More memory, swap or sockets | Does not reduce the repeated work |

## Brief for @dev (S)
- **Goal:** a very large request no longer costs a second full parse on OpenCode's main thread.
- **Build:** in `docs/opencode-plugins-v2/manta-claude-max/lib/fingerprint.ts`, when the incoming body is over 4,000,000 characters, `record` keeps neither body string. It still writes one line with session, model, seat, kind, agent, `bytes`, `diff:"too-large"` and the cache result, and forgets that session's previous snapshot. Teach `scripts/audit/tokens/fingerprint-join.mjs` the new value.
- **Why 4 MB:** about one million tokens of text, so a larger body is images, whatever the project.
- **Settled:** the rewrite, signing, cache settings and sent bytes do not change. The WebSocket path uses the same `record` and gets the same rule.
- **Out of bounds:** image resizing or removal, new settings, other add-ons, the two fixes in `2026-12-29-manta-server-load.md`.
- **Tests:** (1) a 10 MB image body is not parsed by the recorder and gives one line with its cache result; (2) independent case: a 10 MB OpenAI body does the same; (3) a 1 MB body gives the same line as today; (4) small, large, small in one session gives `start`, `too-large`, `start`; (5) the outgoing body is byte-identical with and without the change.
- **Measure:** the table above before and after; diagnostics at 30 MB under 5 ms.
- **Checks:** related tests only while iterating; the full run once, on a short-lived `dev-manta-*` VM, deleted afterwards.
- **On return:** send the branch to @tech-lead for owner review.

**Expected (I):** up to about 0.4 s less blocking per 30 MB request and two fewer large strings held. Ordinary requests are unchanged. A similar photo run would still slow the box.

## What would settle the split
On a VM: OpenCode 2.6.7, a synthetic 60 MB image conversation and a fake provider, 20 steps with the add-ons on and off, comparing CPU per step. If the add-ons are under a third, the remaining work belongs upstream.

## Not verified
- The CPU split; the size of the requests actually sent; whether Manta's own reads of these conversations add to it.
- The cause of the 22 and 24 Dec episodes.

## Separate and urgent: the main disk
It holds OpenCode's history. Writes failed at 23:35 ("no space left on device"), and free space moved between 0.2 and 2.3 GB around 23:46.
