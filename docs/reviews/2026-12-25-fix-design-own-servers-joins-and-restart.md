# Fix design: own servers (#486), joins under way and box restarts (2026-12-25)

Reviewed: points 6 to 8 of `docs/screens/servers/contract.md` (0c23d376), against main 5c78ae30 (PR 1 merged as da2bbc0b).
Verdict: **yes to all three, with the changes below.** They differ from the contract in points 3, 6 and 8; there this note wins.
Nothing a user sees in the mockup changes. One new bug found next to point 6 (section 2), to fix in the same build.

## 1. Problem and root cause

General cause: **the box takes "I wrote it down" or "I haven't heard" for a fact about the server.** Same group as six earlier cases in the area log
("a step that fails or is cut leaves the two sides disagreeing").

Run on the merged code: `evidence/own-servers-2026-12-25/joins-and-restart.mjs`. All CONFIRMED.

| Case | Today | Where it starts (`src/server/ownServers.mjs`) |
|---|---|---|
| 6. Join accepted, server never calls | Listed | `joinServer` writes a full row; `list` shows every row |
| 7. Join cut while the box prepares its answer | Row written for nobody | `joinServer`, after `install()`: the connection isn't looked at |
| 8. Remove just after a box restart | Healthy server loses its access (410), everything stays on it | `remove`: `heardAt` is in memory, and "never heard" counts as silent |
| **New: a repair that fails after downloading the release** | **Working server locked out (401)** | `authenticate`: any call with the new credential ends the old one |

None can be reached by a user today: no screen or call gives out the Add command yet. All four must be fixed before one does.

## 2. The new bug

- During a repair, `join.sh` downloads the release with the **new** credential. The server saves that credential only later, after installing.
- The download already ends the **old** one. If the install then fails or is cut, the running link still has the old one and is refused for good.
- Running the command again doesn't repair it: the box doesn't recognise the server and makes a **second row**. Removing the dead row then shows the
  clean-up command, which on that machine uninstalls the working one.
- The window is long when the server must install another release, which is likely after it lost contact during a box update. Otherwise it is short.
- **My miss.** Round 4 tested a repair refused at the wall proof (credential already saved) and failed re-adds, not this moment.

## 3. Options

| Option | Right on these cases and their neighbours | Cost, fit | Verdict |
|---|---|---|---|
| A. The contract as written: three events, a drop after 15 min, 60 s | Not when the app misses an event (laptop asleep, reconnect): the panel waits for ever. Not for a failed repair: no event ends it. A slow but good install is dropped while its terminal says "added" | Small | No |
| **B. One stored note per join, read as state** | All of them, with one rule: only a real call to the box proves anything | Small, same file, one store | **Chosen** |
| C. The server reports each step of its setup | Finer progress | New route and calls; still needs a time limit for a killed setup | No |

No outside tool applies: this is our own bookkeeping.

## 4. Decisions

**Point 6, yes, changed**

1. A join stores a note on the row: `{ addId, at, first }`. `first`: the box has never had a real call from this server.
   - A second try on a server that never called keeps `first`.
   - A row without a note is listed, so existing rows need no migration.
2. **Only a real poll with the new credential finishes a join.** That one moment removes the note, lists the server and ends the old credential.
   Downloads and `check` calls do none of it. This fixes section 2 as well.
3. **State instead of three events.** `servers:changed` only says "read the list again". `servers:list` also returns
   `adding: [{ addId, name, again }]`, and each row carries the `addId` of its last finished join. The panel then knows:

   | The panel's `addId` is | It says |
   |---|---|
   | in `adding` | setting itself up / repairing |
   | on a row | added / repaired |
   | was in `adding`, now in neither | the setup stopped |

   A missed event costs nothing, because the next read is right. This replaces `joined` in point 3, which I had accepted.
4. **30 minutes, not 15.** Then a first join is dropped and its access ends. **A repair's note ends too, and its row and old credential stay**;
   without that the panel would say "repairing" for ever.
   - Why 30: about 780 MB unpacked (measured on 25 Dec), of which Node is 35 MB to download; the rest I assume at 200 to 300 MB compressed.
     300 MB takes 20 minutes at 2 Mbit/s. The cost of waiting longer is small: only a setup that was killed outright gets here.
5. **The setup proves it can reach the box before it says "added".** Updates already do this; the first setup doesn't.
   Without it, a setup slower than the limit says "added" in the terminal while the box has dropped it.

**Point 7, yes, as written.** Stop before the code is used up, so the same command still works. A cut in the last milliseconds, after saving, is covered by 6.

**Point 8, yes, changed**

6. One answer to "is there contact?", used by the list and by Remove: `heard`, `reconnecting` or `silent`.
7. **90 seconds, not 60, counted from when the box listens.** A server can be up to 40 s in a call that hangs, then wait up to 30 s: 70 s. At 60 s a healthy
   server could still be cut off.
8. Remove during that time is refused with its own code, `reconnecting`: "Your box just restarted and is waiting for this server. Try again in a minute."
9. `silentSince` is stored when a server goes silent and cleared at its next real call: one small write each time, none per poll.
   - Never heard within the 90 s: `silentSince` is the box's start.
   - **It is for showing only.** The 10 minutes before a task moves (PR 2) start again at a box restart. Never compute one from the other.
10. A stored `removing` (PR 3) wins over `reconnecting` in what the list says. The refusal in 8 holds for it too.

## 5. Brief for @dev

- **To:** @dev. **Goal:** the box lists, repairs and removes a server only on proof from that server.
- **This is not PR 2.** PR 2 (tasks on one server) is already being built by job_645e0faa: don't start, continue or repeat it. This is one small PR of its own,
  from main, and it needs nothing from PR 2. Both touch `ownServers.mjs`; whichever merges second takes main in.
- **Read first:** this note; `src/server/ownServers.mjs`; `scripts/worker/server/{join.sh,release.mjs,link.mjs}`.
- **Build**
  1. `ownServers.mjs`: decisions 1, 2, 4 and point 7. An expired note is handled wherever the store is read (list, join, a server's call), without a timer.
  2. `ownServers.mjs`: decisions 6 to 9. A `start()` called once the box listens. With no server added it still creates no file and no timer. An unreadable
     store is logged and must not stop the box from starting.
  3. `ownServers.mjs`: the Add command returns its `addId` (a random id, not the code nor its hash). The list and the joins under way can be read.
  4. `release.mjs`, `setup`: decision 5, after the wall proof and before the link is enabled. Try for up to 30 s, so one lost packet doesn't undo an install.
     Refused because the box stopped waiting: "This took too long, so Manta stopped waiting. Copy a new command from Manta and run it again."
- **Settled:** section 4. The removed server's answer (410) and what it does then stay as they are.
- **Out of bounds:** the `servers:*` calls, the change event and its timer, stored `removing` (all PR 3); the screen (PR 4); tasks on servers (PR 2);
  any new control.
- **Done when** (each fails without the fix)
  - A join that never called: not listed, shown as under way; its first real poll lists it. `check` and the release download don't.
  - A box restart in the middle of a join changes none of that.
  - 30 minutes on: a first join is gone and gets 410; a repair keeps its row, and its old credential still works.
  - A second try on a server that never called: still not listed, and still dropped at the limit.
  - **Repair, release downloaded, then the install fails: the old credential still polls; the command run again gives the same row.**
  - A join cut while the box prepares its answer: no row, and the same command then works.
  - Box restarted, healthy server: Remove refused and access kept. After its poll, Remove cleans it.
  - Box restarted, server silent before: silent at once, with its old time, and removable.
  - Box restarted, never heard for 90 s: silent since the box's start.
  - A setup the box no longer waits for: refused with the sentence, nothing left on the server.
  - **Independent case, on a throwaway VM:** a repair to another release with the OpenCode download blocked. The link must still poll and the box must keep one row.
    Plus `vm.e2e.mjs`, main phase. If the VM key isn't there, say so; I run both at the owner review.
  - Related tests while building, the full check once at the end.
- **Report:** branch, commit, test results, deviations, what was not run.
- **On return:** send the branch to @tech-lead for owner review.
- **Size:** S to M.

**For PR 3:** `servers:list` with `adding`, `servers:changed` without contents, and one timer for the nearest limit in decision 4 so an open page is told.
**For PR 4:** the panel follows the table in decision 3. In the contract's acceptance list, "15 minutes" for a killed setup becomes 30.

## 6. Decisions for the user

None from this check. Still open from the designer, not blocking: "Remove server" on the Box page becomes "Unpair this box". Recommended: yes, so it can't be
taken for removing one of the added servers.

## 7. Unverified

- The box side was run here; the server side of the new bug (order of download and save) is read in `join.sh` and `release.mjs`, not run on a real server.
- Compressed download size, except Node's (nodejs.org, 25 Dec).
- If the box's own address is down for more than 90 s after a restart, healthy servers show as silent and can be removed by hand. Accepted: the dialog says there is
  no contact and gives the clean-up command.
