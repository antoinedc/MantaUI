# Owner review: own servers PR 2, "Tasks on one server" (#486)

```
VERDICT: CHANGES
(a) Safe to merge with the switch off: yes. No task reaches a user's server without it.
(b) Before the 10 real tasks: changes 1 to 4, then the machine runs in section 4.
COMMIT: 33aac6a809   CORPUS: none for this area; related tests run here (28 files, 0 failures) and probes in evidence/own-servers-2026-12-25-tasks/review/
UNVERIFIED: section 4. No real-server run was done in this review.
```

## 1. The Debian problem

**Cause: one refused login, not Debian.** The Claude add-on remembers a login the model service refused and never sends it again. On a user's server that "login" is the workspace's fixed placeholder; the real one is added by the proxy. So after one 401 the add-on has no login left, and it sends later calls as OpenCode built them: straight to Anthropic, with no login.

- CONFIRMED with the real add-on code (`login-after-401.mjs`): calls 1 and 2 go to the proxy; every call after the 401 goes to `api.anthropic.com` with no login. A renewed login doesn't help, because the placeholder stays the same.
- Code: `docs/opencode-plugins-v2/manta-claude-max/lib/exchange.ts`: `markDead` in `recover`, `liveUsable`, and the "fail open" return in `onRequest`. The code is older than this PR.
- HYPOTHESIS: Debian showed it and Ubuntu didn't because of timing: whether another call (such as the title) was refused before the task's own call left. Dev's run output isn't committed, so I couldn't check the order or the exact message.

**Can a task get past the walls this way?** Not through this. The direct call goes to a public address, which the walls allow on purpose, and carries no login. The proxy keeps the login out of the task's reach; it isn't a network wall. But looking at name resolution on Debian turned up a real hole: change 2.

## 2. Changes

1. **[Before real tasks] One refused login breaks the task for good.** Any 401 is enough: an access token that expired before its renewal arrived, or a server restart, which clears the logins from memory while the task starts again.
   - Fix: with the login proxy set, never mark the placeholder dead, and never let a Claude call leave for anywhere but the proxy (no identity: answer with the add-on's own error).
   - Passes when: after a 401, the next call goes to the proxy with the placeholder and succeeds once the login is renewed. Without the proxy, today's behaviour is unchanged.

2. **[Before real tasks; security] The walls can open the cloud's metadata address.** `allowed()` and `prepare` (`workspace.mjs`) open every name server in `/etc/resolv.conf`, all ports. Where that is 169.254.169.254, a task can read the server's cloud identity. The check at joining passes, because it runs without those exceptions.
   - CONFIRMED in the generated service file (`resolver-opens-metadata.probe.mjs`): `IPAddressAllow=203.0.113.7 169.254.169.254`. Not tried on a cloud server.
   - Who: servers that ask the metadata address directly for names. I know Google Cloud and Oracle use it for DNS, but did not confirm that on their pages. Ubuntu usually has a local resolver (127.0.0.53) and isn't affected.
   - Fix: run the wall check with the same exceptions a task gets, so such a server is refused at joining with the existing message; and never put a 169.254.169.254 exception in a service file.
   - Passes when: with that name server, joining is refused, and neither `start` nor `prepare` opens the address. A server with 127.0.0.53 or an ordinary private name server still joins.

3. **[Before real tasks] A follow-up of a Freestyle task goes to the user's server.** `remoteJobs.nextRound` names the server whenever it is reachable, and `ownPlugin.admit` checks only the servers' own records. The kept Freestyle machine, with any uncommitted files, is left behind.
   - CONFIRMED at the chooser (`follow-up-of-a-freestyle-task.mjs`). Only with the switch on and Freestyle in use.
   - Fix: in `admit`, a job Freestyle's set holds stays there.
   - Passes when: round 2 wakes the machine of round 1, for each of the two kinds.

4. **[Before real tasks] The "it may still run there" warning can be lost.** It is only in the task's end message, and a cut-off task that Manta resumes by itself doesn't post that message (`delegate.mjs`, `resume` in `finishV2Job`). Found by reading.
   - Fix: carry the note to the resumed round, in its instructions and in its end message.
   - Passes when: a lost task that resumes by itself shows the warning in the chat once.

5. **[With the above, small] A failed wall check is never tried again.** The link checks once, at its start. The check counts "no network yet" as an open wall, so a home server that starts before its router could stop taking tasks until its next restart. Tasks then run on the box, so nothing is lost.
   - Fix: while the walls are not proven, the link checks again every 10 minutes. Tasks it stopped stay stopped.

## 3. Dev's claims and open cases

| Claim or case | Result |
|---|---|
| The check in `workers.mjs` for a question id another task holds | **Proven.** Without its line the test fails (18 pass, 1 fails); with it, 19 pass |
| The same rule in `pendingAsks.mjs` | Works in both orders (`ask-ids.mjs`). Two of its three conditions can be removed with no test failing: the live question and the re-read. Add both |
| A given-up worker's machine is not woken again (`plugin.mjs`) | No test in `plugin.test.mjs` fails without it. Add one |
| 10 GB stay free; failed walls stop tasks; the box checks its own address | Each test fails without its fix |
| Install tested at 450 s; silence limit cut to 1 minute on the machine | Accepted: the rule's times are unit-tested, and the machine showed the mechanism. By Dev's report only |
| "Every line passes except Debian" | **Not verifiable:** the scripts are committed, their output isn't |
| A cut-off task goes on running | Accepted with change 4. It has no git remote, and the box refuses its tool calls once it is given up. It can still use the model and call public addresses until the server is heard again and the next 10-minute sweep, or its own time limit |
| Key error every 10 minutes without a Freestyle key | Real, by reading: the Freestyle set still sweeps. Log noise only; skip the sweep without a key if it is one line |
| The join code in auth.log | Accepted: it works once, for 15 minutes, and only administrators read that log. A failed join can leave it valid for the rest of the 15 minutes |
| Real model and follow-up round on a server | Must be tried before the 10 tasks (section 4) |

## 4. Not checked

- **No server run.** This task's machine has no Freestyle key, root or Docker access, so I started no server. The Debian order of events, the walls on a real cloud, and Dev's machine results are unconfirmed.
- Still needed, on throwaway servers with a time limit: the Debian case with a scripted model that refuses once and then accepts; a restart in the middle of a task; one real-model task with a follow-up round.
- The joins branch (76049a3f): not in this repository, and its shortened name can't be fetched.

## 5. Merge order

**The joins branch first, then this one.** It repairs joining, which this PR builds on, and it is the smaller change to `ownServers.mjs`. This rests on the description I was given of its `list()`.

What this PR must then adapt, and test:
- `list()` must still return `address`, and `reachable`, `send` with a file and the project download must survive the merge.
- `workers.mjs` takes the first server of `list()`. Leaving out never-called servers helps: a failed join can no longer hide the working one.
- "Never called" must be remembered on disk. `heardAt` is in memory only, so after a box restart every server looks never-called. The box would then not start the servers' part for a tailnet-only box, and running tasks would not be picked up.

## 6. Brief for @dev

- **Goal:** a task on a user's server survives a refused login, can't reach the cloud's metadata address, and stays where its work is.
- **Start from:** 33aac6a809, after merging main with the joins branch in it.
- **Read first:** this note; the probes in `evidence/own-servers-2026-12-25-tasks/review/`.
- **Settled:** the proxy, the walls' list, the server calling the box, 10 minutes of silence, one server for now.
- **Build:** changes 1 to 5; the three missing tests of section 3; section 5's adaptations.
- **Out of bounds:** new controls or settings, choosing between servers, the frozen protocol, Freestyle's behaviour without a login proxy.
- **Done when:**
  - Each "passes when" above is a test that fails without its fix.
  - After a box restart, a joined server that hasn't called yet keeps its tasks.
  - The three machine runs of section 4 pass, on Ubuntu and Debian, with their output committed. Servers named `dev-better-ui-…`, a time limit on each, always deleted.
  - The full check passes once at the end.
- **Safety:** planted, worthless logins only. If a rule refuses a command, stop that part and report it.
- **Report:** branch, commit, results per line, deviations, cases left unhandled.
- **On return:** send the branch to @tech-lead for owner review.

**After sign-off** (lead): the 10 real tasks from two projects on one server, compared with the box.
