# Fix design: the release check must fail when Claude sign-in can't start (2026-12-24)

Tracker: #478 (parent #251). Reviewed: main `c04be8a6`. Related: #260, #353, #476, #683, #684.

**Choice: judge the terminal check again, and add a check that starts a Claude sign-in the way the apps do.** The user already decided to keep the check
(2026-12-23, comment on #353). This note only says how.

## Problem and root cause

- **The check exists but can't fail.** "Server update check" opens a terminal after the update, then ignores the answer and prints "skipped" or "not judged"
  (`scripts/smoke/box-update.sh:8`, `:113-124`). #2185 did this on the earlier decision that terminals are retired; the user reversed that on
  23 Dec, about an hour before #2185 merged, and the PR wasn't updated. CONFIRMED by reading.
- **Sign-in depends on the same part.** Sign-in and the CLI install both go through `pty:spawn` (`rpc.mjs:3403`) to `node-pty` (`pty.mjs:143`). CONFIRMED by running
  this checkout's own sign-in calls:

| `node-pty` | Claude sign-in | CLI install |
|---|---|---|
| Binding missing (this machine, not simulated) | fails: "Failed to load native module: pty.node" | not run |
| Made to fail on load | fails, same way | fails, same way |
| Binding compiled | real CLI shows its link and reads a typed code (a malformed one, refused) | not run (it would download the CLI) |

- Not run: published 1.5.0 itself. Its x64 terminal failure is recorded in `evidence/251/`; the table shows sign-in must fail with it.

## What already protects the next release

The hole is narrower than the item says. Packing already stops on a binding that needs too new a system (`glibc-floor.mjs`), and on one that doesn't load on stock Ubuntu
22.04 and Debian 12 (`check-bare-node.sh`). So #260 itself can't come back unseen on Linux. Not covered: the part loads in the package but doesn't
work on an updated box, and all of it on macOS beyond the load test on the build machine.

## Options

| Option | Today | After #476 step 1 (sign-in stops using `node-pty`) | Verdict |
|---|---|---|---|
| Judge the terminal check only | Covers sign-in, indirectly | **Covers nothing about sign-in**, and is deleted in #684 | Not enough alone |
| Sign-in check only | Covers sign-in | Still covers it, no change needed | Leaves the terminals that older apps still open for 90 days |
| **Both** | Covers both | Sign-in check stays; #684 deletes only the terminal one | **Chosen**: the terminal check is already written |
| Real Claude CLI in the check | Closest to a user | Same | No: downloads a moving version on each run; a stand-in tests our part |

## Build brief for @dev

**Goal:** the update check goes red when an updated box can't start a Claude sign-in or open a terminal.

**Read first:** this note; `scripts/smoke/box-update.sh`, `box-update-client.mjs`; `rpc.mjs:393-475` and `:3403-3425`.

**Build** (only `scripts/smoke/box-update.sh` and `box-update-client.mjs`)
1. `use()` runs terminal, sign-in and chat, always all three, prints each result, and returns 1 if any failed. Remove the "skipped / not judged / pending #353"
   lines and fix the header comment. The `after` and `after-restart` messages say "a check above failed", not "no chat answer".
2. New client command `signin`:
   - open `/events?kinds=pty` and wait until it is open;
   - call `opencode:provider-auth` with `{action:"start", id:"anthropic"}`; anything but shape `claude-login` is a failure that prints the answer;
   - call `pty:spawn` with the returned `sessionKey` and `cwd`, launcher `claude-auth-login`;
   - wait for the stand-in's link, send a code ending in `\r` through `pty:write`, wait for the stand-in to repeat the code;
   - always `pty:kill`; time limit 25 s; on failure print the last 500 characters.
3. `box-update.sh` puts a stand-in `claude` in `/usr/local/bin` after the published release is installed and before `use before`. For `auth login` it prints a
   link with a marker, reads one line and repeats it. `--version` prints a normal version line. Everything else exits 0.

**Settled**
- `before` stays unjudged. On x64 it must show terminal and sign-in failing on published 1.5.0: that is the proof that both checks can fail.
- The stand-in must be found by the **login shell**, which resets `PATH` (in my test the real CLI ran instead of a stand-in placed earlier on `PATH`). Pass only on the marker, so a real
  `claude` on a runner fails loudly.
- Go through the same calls as the apps. Don't use `/pty` for sign-in: it refuses that launcher on purpose.
- Check sign-in by its result, never by `node-pty`, so #476 step 1 passes it unchanged.

**Out of bounds:** `.github/` (the check already runs when these scripts change, and agents can't publish CI edits), server and app code, the glibc and
stock-system checks, making this a required check, any real sign-in.

**Acceptance:** one CI run of "Server update check" on the branch, linked in the report:
- x64, arm64, macOS: terminal, sign-in and chat all OK in `after` and `after-restart`;
- x64 `before` (while 1.5.0 is the published release): terminal and sign-in both FAIL with `pty.node`, chat still runs, and the script prints that the published release failed a check;
- arm64 `before` (independent case, a good binding): both OK.
- If macOS gets no runner, re-run that job; two green platforms are not a pass.

**Size:** small, one PR. **On return:** send the branch to @tech-lead for owner review.

## Before the server tag (lead)

1. Merge this first if it is ready. It need not hold the release: the terminal result is already printed.
2. Run "Server update check" by hand on the exact commit to be tagged. All three platforms green, and each log says "terminal OK" (and sign-in OK, once built) for `after` and
   `after-restart`. Until this is built, **read those lines: green alone doesn't include them.**
3. This run is still owed: on #2300 (the updater fix) the macOS job never started because GitHub had no Mac runner. "macOS install smoke" did pass there, but it doesn't open a terminal
   or sign in. I found no run on main since.

## Later items

- #476 step 1: no change to this check; it must stay green.
- #684: delete the terminal check with `/pty`. The sign-in check stays. This replaces "the terminal check becomes the sign-in link" in the #476 note.

## Decisions for the user

None.

## Unverified

- The terminal lines in past CI runs: reading logs needs a GitHub sign-in this session doesn't have.
- The `signin` command against a full box: I ran the server's sign-in handlers directly, without OpenCode or HTTP.
- That no GitHub runner has its own `claude`; the marker rule covers it.
