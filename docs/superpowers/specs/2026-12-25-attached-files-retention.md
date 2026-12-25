# Attached files don't stay forever, and can't fill the disk — spec

Status: draft for tech check. Item #716 (high), follows #656. For @tech-lead, then @dev. No screens, no new control or setting.
One number waits for the user (§10, Q1). It is a single constant, so nothing else depends on it.
Builds on: #2267 (large files are named to the agent instead of stored in the message, merged, not released), #656 (attach any size,
in review), #93 (idle conversations are archived, never deleted).

## 1. Problem

**Story.** You drag a 4 GB screen recording into a chat. It is too large to go inside the message, so the server keeps it and tells the
agent where it is. The agent answers and you move on. The recording stays on the server for good: the upload cleanup skips it, and even
deleting the chat leaves it there. A few of these fill the disk, and a full disk stops every project on the server, not just this chat.
The only way out today is to find the hidden folder and delete files by hand.

**Two separate faults:**
1. Nothing ever removes a kept file.
2. Nothing stops an upload that doesn't fit. Removing old files doesn't help when the disk fills in one afternoon.

**Who has it.** Everyone who attaches large files, once #656 ships. Not measured: how much people attach. Disks do fill: the dev box's
system disk had 368 MB free on 15 December (#58), from other causes.

**How we'll know it worked**
- No kept file is older than its limit (today: no limit), read on the dev box 35 days after release.
- An upload never takes the server below 2 GB free (today: it can take it to zero).
- Must not get worse: a file in use in a chat is never removed; screenshots and other small files attach as today, also on a nearly full disk.

## 2. Appetite

One pull request. That rules out a storage screen, a "delete files" button, new settings, warnings, notifications and quotas.

## 3. Scope

**In**
- A kept file is removed 30 days after it was last attached or opened.
- Deleting a chat deletes the files kept for it.
- A large file that doesn't fit is refused before it is sent, with the reason.
- Desktop and iPhone; Linux and macOS servers.

**Out**
- Files stored inside messages (small pictures, PDFs, texts). They live and go with the conversation.
- Files the agent sends you, voice notes: they already expire.
- Files the agent copied into a project. Those are project files.
- Deleting files early to make room. Never remove something still within its limit; refuse the new file instead.
- Any other cause of a full disk.

**Accepted limits**

| Case | What happens | Why acceptable |
|---|---|---|
| You return to a chat after the limit and ask about the file | The agent finds it missing; you attach it again | You normally have the original. The chat still shows the file's name |
| Something else on the server reads the file (a search, a backup) | It counts as opened, so the file stays longer | Errs towards keeping |
| The server's disk doesn't record when files are opened | 30 days from the last time it was attached | Still a clear rule; Linux records it by default |
| You delete the chat where the file was attached, but a fork or a later part of it still mentions the file | The file is gone there too | You confirmed a deletion that says it can't be undone; tracking shared use costs more than attaching again |
| Files kept before this ships | The 30-day rule applies; deleting their chat doesn't remove them | Nothing recorded their chat, and #2267 isn't released, so only our own servers have any |
| Two large uploads at once both fit alone, not together | One is stopped partway, with the same message | The check on every piece protects the disk |

## 4. Options

| Option | For | Against | |
|---|---|---|---|
| **A. 30 days unused, or when the chat is deleted, plus a disk check** | Bounded, needs nobody, files in use stay | A file can be missing in an old chat | **Chosen** |
| B. Follow the existing upload cleanup setting (24 hours by default) | Least work | Large files unreadable the next day, the very thing #2267 fixed | No |
| C. Only when the chat is deleted | Nothing disappears by itself | Most chats are never deleted, so the disk still fills, then every large upload is refused | No |
| D. A size limit, oldest files out first | Hard bound on size | One new video silently deletes files you still use | No |

On 24 December the user ruled that *conversations* must never be deleted for age (#93). That was about their text, for later analysis.
This spec keeps every conversation; only the large files beside it expire. Because the two are close, the limit is the user's to confirm (Q1).

## 5. User stories

**US-1 (P1). Old files go by themselves**
- Given a kept file last attached and last opened over 30 days ago, when the hourly cleanup runs, then the file and its empty folder are
  gone; and the conversation and the file's name in it are unchanged.
- Given a file attached 40 days ago that the agent opened 5 days ago, when the cleanup runs, then it stays.
- Given a file attached 40 days ago and attached again today from its kept location, when the cleanup runs, then it stays.
- Given the upload cleanup setting is "Never (keep)", when the cleanup runs, then no kept file is removed for age.
- Given a file whose dates can't be read, when the cleanup runs, then it stays, and the other files are still handled.

**US-2 (P1). A file that doesn't fit is refused**
- Given 5 GB free, when you attach a 4 GB file, then the attachment turns red at once with "Not enough disk space on the server for this
  file. Free some space there, then attach it again."; and nothing of it stays on the server.
- Given free space drops below 2 GB during a large upload, when the next piece arrives, then the upload stops with the same message and
  what had arrived is deleted.
- Given 1 GB free, when you paste a 3 MB screenshot, then it attaches as today.
- Given the same refusal on the iPhone, then it shows that sentence, not "Upload failed".
- Given the free space can't be read, when you attach a file, then it uploads as today.

**US-3 (P2). Deleting a chat deletes its files**
- Given a chat with a kept 4 GB file, when you choose Delete session and confirm, then the file is gone and the space is free.
- Given the same upload was sent in two chats, when you delete one, then the other can still open it.
- Given an idle chat is moved to the archive (#93), then its files are **not** deleted by the move.
- Given closing a chat's window without deleting the conversation, then its files stay.
- Given a file can't be deleted, then the chat is still deleted, the failure is logged, and the 30-day rule removes the file later.

## 6. Requirements

- **FR-001** A kept file's age counts from the later of: last attached, last opened. Limit: 30 days, one constant.
- **FR-002** The existing hourly upload cleanup does this. "Never (keep)" turns off removal for age; the other values of the setting don't
  change the 30 days.
- **FR-003** Only files inside the kept folders can be removed. Links are not followed.
- **FR-004** A file kept from now on is tied to the conversation it was sent in. Deleting that conversation for good removes it. Moving it
  to the archive, or bringing it back, does not.
- **FR-005** A file over 16 MB is refused when it would leave less than 2 GB free: before the first byte is stored when the size is known,
  and again on each piece. Files up to 16 MB are not checked.
- **FR-006** The person sees the server's sentence on desktop and iPhone.
- **FR-007** The help of the "Upload cleanup interval" setting says what is now true: "How long files you send stay on the server before
  they are deleted. Files too large, or of a type the model can't read, stay until unused for 30 days. Never keeps everything."
- **FR-008** Each cleanup that removes kept files logs one line: how many, how many bytes. No file names.
- **FR-009** Everything arrives with the normal update; no step for the user. No file is removed for age earlier than 30 days after it was kept.

## 7. Technical approach (high level)

Parts touched: the upload cleanup, the step that keeps a file when a message is sent, the upload route, conversation deletion, the
setting's help, the attachment error on iPhone.

**Contract for a refused upload** (server, desktop and iPhone build against it)
- `POST /api/upload`, first request of a file over 16 MB: new header `X-Upload-Size: <total bytes>`. Absent or not a whole number: ignored;
  a request's own `Content-Length` and the check on each piece still apply.
- Refusal: `507 { "error": "Not enough disk space on the server for this file. Free some space there, then attach it again." }`.
  Class 1 (a person reads it). All other answers of the route stay as they are.
- Older apps don't send the header. They are refused on the first piece that would cross the limit.

**For the tech check**
1. **How a file is tied to its conversation.** Suggested: a folder per conversation inside `kept`. The same upload sent twice is then two
   links to one file, which costs no space and lets each chat delete its own. Paths already written in messages must keep working, and
   #656's rule that lets the agent read the kept folder must cover the extra level.
2. **Where to hook deletion.** After the filter that hides the archive's own deletions (#93), or a move to the archive deletes files. The
   mover isn't merged; the test in US-3 must exist whichever lands first.
3. **Last opened.** Linux updates it at most daily by default ("the file's last access time is always updated if it is more than 1 day
   old", [mount(8)](https://man7.org/linux/man-pages/man8/mount.8.html), read 25 Dec 2026), precise enough for 30 days. macOS: not checked.
4. **Don't reword the note that names files to the agent.** Old messages are recognised by its exact text.

## 8. Libraries considered

Fetched 25 Dec 2026 (npm, GitHub, deps.dev).

| Need | Chosen | Considered | Why not |
|---|---|---|---|
| Free space | Node's built-in `statfs`, already used here | `check-disk-space` 4.0.0 (22 Oct 2026, 5.1 M downloads a week, 113 stars, MIT, no dependencies) | Same answer; already have it |
| Removing old files | The existing hourly cleanup | `find-remove` 5.1.1 (6 Mar 2025, 17 k a week, 62 stars, last push Mar 2025, MIT, 1 dependency) | Doesn't know about our conversations; a second cleaner beside ours |
| Upload protocol with sizes | One header on #656's upload | `@tus/server` 2.4.8 (24 Dec 2026, 276 k a week, 1,110 stars, MIT, 4 dependencies) | Would replace an upload already built on both apps to gain one number |

## 9. Risks

1. **The archive deletes files by accident.** It removes a conversation from OpenCode, which looks like a deletion. Covered by US-3 and tech check 2.
2. **A file someone needed is gone.** Limited by counting from last use, by "Never (keep)", and by the original on the person's device.
3. **#656 is still changing** the same upload code. Build on its branch or after its merge, and release this no later than #656: that is what
   makes filling the disk easy.

## 10. Open questions

- **Q1 (user; doesn't block the tech check or the build, blocks release). How long?** Recommended: 30 days unused. Alternatives offered:
  90 days unused; only when the chat is deleted (then drop US-1 and FR-007's second sentence).

**Assumptions**
- 2 GB free is the right floor. It is the one other parts of the server already use.
- "Never (keep)" is meant to cover these files too: its help says "keep everything" today.

## 11. Hand-off

**Goal.** Attached files that stay outside messages go when unused for 30 days or when their chat is deleted, and a large upload can't fill the disk.
**Must keep.** Every conversation; files in use; small attachments on a full disk; the upload cleanup's current behaviour for everything else.
**Done when.** Each line of §5 has a test, except the iPhone message, which is checked in the iOS app. Cleanup tests use injected dates and a temporary folder.
**Settled, don't reopen.** Section 3's limits and Out list. No new control, setting, notification or screen.
**Checks.** Related tests while iterating; the full test suite and typecheck once at the end, on the remote test machines, not on the shared server.
**After release.** The lead schedules one check, 35 days later, on the dev box: the oldest last-use date among kept files is at most 31 days
(else the cleanup is broken), and the kept folders' total size, to judge whether 30 days is right.
**Next.** @tech-lead for section 7, then @dev. No design work.
