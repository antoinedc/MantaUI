# Fix design: kept attached files expire, and large uploads can't fill the disk (#716) (2026-12-25)

Reviewed: spec `docs/superpowers/specs/2026-12-25-attached-files-retention.md` (86ddf7ea); #656 at a25b800d (in its review round 2);
main at c0a6aa9d; the archive mover (#93) at 400b786e.

**Choice: the spec's option A, built into the existing hourly cleanup and the existing "conversation deleted" reaction. The file's own
dates are the only record; no new store.** Ready to build, with five corrections to the spec (below). The builder follows this note where
the two differ.

## Problem and root cause (CONFIRMED by reading)

- `promptAttachments.mjs` `keep()` links a file into `<uploads>/<project>/kept/<batch>-<inode>/<name>`. `uploads.mjs` `listUploadBatches`
  only looks at folders with a numeric name, so `kept` is skipped forever. Nothing reacts to a conversation's deletion.
- `uploadRoute.mjs` never looks at free space.

## The spec's four questions

1. **Tying a file to its conversation: a folder per conversation**, `<uploads>/<project>/kept/<ses_…>/<batch>-<inode>/<name>`.
   - Paths in old messages stay valid: nothing is moved.
   - #656's read rule `<uploads>/*/kept/*` already covers the extra level: OpenCode turns `*` into "any characters, slashes included".
     Read in the 1.19.6 binary here; on 2.6.7, #656's review saw the rule work on paths that already have a slash after `kept/`.
2. **Hook: beside the chat-snippet cleanup in `index.mjs` `pumpRest`** (`forgetWidgetsOfSession`, on `session.deleted`). It has exactly the
   meaning we need. The archive's own deletions are dropped earlier (`historyArchive.swallows`, first line of the event pump), and the mover
   registers its ids before it deletes. Deleting an archived conversation for good reaches the same place through `onDeleted`.
   This part of the archive is already on main, so the build doesn't wait for the mover.
3. **macOS: the spec's rule is wrong there as written.** By default a Mac's disk (APFS) records a read only when the last-opened date is
   strictly older than the last-modified date, so only the first opening after a write counts, and Macs never refresh an old date
   ([Eclectic Light, 12 Aug 2024](https://eclecticlight.co/2024/08/12/whats-the-time-mr-apfs-with-a-new-version-of-precize/);
   [measured on macOS 27.0.1, 30 Sep 2026](https://mintstorage.app/build-journey/macos-access-time-first-read-every-mmap/); both read
   25 Dec 2026). A file opened every day would be deleted on day 31. Fix in "Settled", 1.
4. **The note's text is not touched.** Agreed.

## Corrections to the spec

| # | Spec | Correction |
|---|---|---|
| 1 | Age = later of attached, opened | Also needs the date re-arming below, or files in use are deleted on Macs |
| 2 | US-3: after deleting the chat "the space is free" | The kept file is a second link to the upload. The space is freed only when the original goes too (up to 24 h or 7 days later; never under "Never"). Delete the original with it when no other chat keeps it |
| 3 | US-1: "the file and its empty folder are gone" | An agent can unpack an archive next to the file; those files would stay forever. The unit is the attachment's folder: it goes when nothing in it was used for 30 days |
| 4 | FR-005: free space read before the first byte | On a server that never had an upload the folder doesn't exist, the read fails, and "can't be read: upload as today" lets the first file through. Create the uploads root first |
| 5 | Refusal only from the measured free space | A write that runs out of space anyway (`ENOSPC`, `EDQUOT`) gives the same 507 and the partial file is deleted, instead of the vague 500 |

One more accepted limit: when a long chat was continued automatically in a new conversation, deleting it deletes only the last part's files,
as it deletes only the last part's text today. The earlier parts' files go by the 30-day rule.

## Options

| Option | Right on the case and its neighbours | Cost | Fit | Verdict |
|---|---|---|---|---|
| **A. File dates + folder per conversation** | Yes on Linux and Mac, with the re-arming; survives restarts; nothing to get out of step | A date read per kept file per hour | Existing cleanup, existing deletion reaction | **Chosen** |
| B. A small database of kept files (chat, last used) | Can't see the agent opening a file with its own tools, so "last opened" needs the dates anyway | New store, migration, repair after a crash | Second truth beside the files | No |
| C. Off-the-shelf cleaner (`systemd-tmpfiles`, `find -atime`) | Wrong on Macs for the reason above; doesn't know conversations | None in code, a service per system | Linux only | No |

Free space: `jsonStore.mjs` already exports `defaultFreeBytes(dir)`. Use it; don't write another, don't refactor the other copies.

## Build brief for @dev

**Start:** merge the newest #656 branch into yours (or main, once #656 is merged). Release no later than #656.

**Build**
- `promptAttachments.mjs`: `splitPromptAttachments` and `keep` take the conversation id (`opencode.mjs` `fileInputs` has it).
- `uploads.mjs`: a sweep of the kept folders in the same hourly tick, and a "forget this conversation's files" function.
- `index.mjs` `pumpRest`: one line beside the snippet cleanup; failure logged, never thrown.
- `uploadRoute.mjs`: the space check and the 507. Desktop (`httpApi.ts`) and iPhone (`MantaAPIClient.swift`) send `X-Upload-Size` on the
  first piece of a file over 16 MB.
- iPhone `ComposerView.swift`: both upload failures (document and photo) show the server's sentence when there is one.
- The setting's help (FR-007); `docs/repo-notes/file-transfer.md`.

**Settled**
1. **Last used = the later of the file's two dates (opened, modified).**
   - Attaching sets modified = now and opened = one second earlier, also when the file was already kept. The next read is then recorded on
     Linux and Mac.
   - The hourly sweep re-arms: when opened is not earlier than modified, it sets modified = that opened date, and opened one second
     earlier. Last used doesn't change; the next read counts again. This also runs under "Never (keep)"; only the removal is off.
   - Tried on Linux (`relatime`) through a second link: both reads were recorded. On a Mac: not run, only sourced.
2. **An attachment's folder** ages by the most recent of: its own modified date, and last used of every file below it. `lstat`, links not
   followed. Any date that can't be read: it stays. Its own date keeps an empty folder that a send is just filling, and dates files kept
   before this ships.
3. **Layout.** Directly under `kept/`: a name `ses_…` is a conversation; anything else is an attachment's folder from before (age rule only).
   After a removal, remove empty parents (`rmdir`, ignore "not empty").
4. **Conversation id becomes a path that is deleted recursively:** accept only `/^ses_[A-Za-z0-9]+$/`, when keeping and when deleting.
   Otherwise keep in the old place, and delete nothing.
5. **Attached again from a kept path** (any chat): no early return any more; link it into this conversation's folder. The folder name stays
   `<batch>-<inode>`: strip the file's own `-<inode>` ending from the parent's name before adding it, so it doesn't grow and two different
   files never share a name. In the same chat that is the same path (`EEXIST`, fine).
6. **Deleting a conversation:** in every project's `kept/`, remove its folder. For each `<batch>-<inode>/<name>` removed, look at
   `<project>/<batch>/<name>`: if it has that inode and no other link left, remove it and its folder when empty. Check first that the
   conversation has a folder: hidden one-shot conversations are deleted by the hundreds.
7. **Space check order:** validate the request (400, 409) first, then space, so a stray request can't delete a partial file. First request:
   the larger of `X-Upload-Size` and `Content-Length`, only when over 16 MB. Later pieces: always, with their `Content-Length`. Refuse when
   free minus that is under 2 GiB. A refused later piece deletes the partial file and its folder when empty.
8. **Answer 507 without closing the connection.** Node throws away the unread body and the client gets the sentence (tried here with
   Node's client at 16 MB and 300 MB). Don't destroy the request.
9. #656's round 2 may keep files for a task started with "@agent": pass the chat they were attached in.

**Out of bounds:** no store, setting, control, screen or notification; no early deletion to make room; no change to the note's text, the
read rule, or the cleanup of ordinary uploads; no resumable-upload work.

**Acceptance** (temporary folder, injected dates; spec §5, plus)
- Attached 40 days ago, opened on day 10 and again on day 35, with a stand-in that records a read only when opened < modified: stays on day 40.
  The same test without the re-arming must fail.
- An unpacked file used yesterday keeps its attachment's folder; when nothing was used for 30 days all of it goes.
- A link inside the folder pointing outside: its target is untouched.
- Ids `..`, empty, `ses_a/../b`: nothing deleted.
- Same upload in two chats: deleting one keeps the other's file and the original; deleting both leaves neither.
- An id the archive holds: its "deleted" event is swallowed and the files stay; deleting that archived conversation for good removes them.
- Independent case, not the video of the story: a small file of a type the model can't read (a 20 KB zip) follows the same age and deletion rules.
- First upload ever, uploads folder missing, disk nearly full, large file: 507.
- `ENOSPC` during a write: 507, no partial file. A 3 MB picture with 1 GB free: 200.

**Checks:** related tests while iterating; the full suite and typecheck once at the end. Swift can't be compiled on Linux: say so.
**Size:** medium, one pull request.
**On return:** @reviewer, as usual.

## Live checks for the lead
- Before release, on a Mac server: attach a zip, let the agent open it, wait for the cleanup (hourly), open it again; `stat -f '%Sa' <file>`
  must show the second opening. Until then the Mac half is sourced, not proven.
- 35 days after release: the spec's §11 check.

## Decisions for the user (recommendation first)
- Already asked by the spec (Q1): 30 days unused; 90 days; or only on chat deletion. It blocks the release, not the build. With "only on chat
  deletion", the sweep of kept files and its date handling are dropped; the rest stands.

## Unverified
- The Mac behaviour on a real Mac server, and volumes other than APFS.
- That a browser or iPhone shows the 507 while still sending: at worst it shows after that piece (16 MB). Older apps that send a file in one
  request see it after the whole file.
