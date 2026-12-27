# Owner review: a cloud task never starts without the Claude login (2026-12-27)

```
VERDICT: SIGN OFF
COMMIT: 24f8c8b4cb   EVIDENCE: evidence/machine-login-2026-12-25/
UNVERIFIED: a good login passes the check (needs a real login); why Freestyle missed the login; the real box
CHANGES: none
NEXT: lead merges, updates the box, then the live check below at once
```
Design: `2026-12-25-fix-design-machine-login-missing.md`. Every part is met. One deviation, accepted.

## Blocking findings
None.

## Non-blocking findings
1. **A follow-up with unsaved work does not move to the box when the check fails.** It is refused, the lead gets an error, and the machine is paused again with its work. A later try checks again. This is the existing rule (a round moves only when nothing is left on a machine) and the safe one; my design said too broadly that "the task goes to the box". No change.
2. **The 30 s limit does not stop tries already under way.** On a machine with unsaved work a left-over command arrives after the pause, and on Freestyle a command wakes a paused machine (measured: 0.3 s). Nothing is lost: the 10-minute sweep pauses it again, so it costs minutes of machine time. It needs a slow wake and a failed check together. The same could already happen with the command that starts the worker. When this file is next changed: stop the tries once the limit has passed.
3. **The error says "not added" also for a login that was added and refused** (expired or revoked). Tell them apart by the address in the error: Anthropic's own means it was not added, Freestyle's means it was.
4. **Only 400 is tested as a pass.** Refusing 429 as well keeps all tests green. The shipped command is right (run by hand, below). Add 429 and 503 to that test when next there.

## The five questions
**1. Can it refuse healthy machines?** Only on a 401 or no answer. The real command against a local stand-in: 200, 400, 403, 404, 429, 500, 503 and 529 pass; 401, no DNS and a silent server are refused.
- A good login should give 400: a wrong one gets its 401 for the same empty call, so the login is judged before the body. Inferred, not tried. If wrong, every cloud task runs on the box, visible at the first launch.
- Refusing on no answer is right. It takes three failures in a row, up to about 17 s, and the worker's first call would fail the same way.
- A new task then runs on the box: read through to the launch code, and its refusal tests pass. Exception: finding 1.
- Cost: about 0.35 s per start, against a median start of 7.3 s for a new machine and 4.9 s for a woken one (journal, 26 and 27 Dec, own servers included).

**2. Unsaved work.** Never deleted. Failed check: paused again (test). Limit cut in during the tries, run against the fake with a command waking the machine as Freestyle does: paused, woken by the left-over command, paused again by the sweep, never deleted, same delete date. With nothing unsaved: deleted, and the left-over command finds nothing.

**3. The variable.** It is set only in the task machine's service file. The box's own service files don't have it, and without it the add-on behaves as before (its test is unchanged and passes). Own servers reuse that service file, so they do get it, but each workspace also has the login proxy set, which already has the same effect. The check itself is Freestyle's only.

**4. Secrets.** The command holds only the fixed placeholder and prints a status and an address. The diff has no login, key, session, job or machine id, and no user, server or other project's name. The made-up token is visibly made up.

**5. Update.** Automatic. The check runs in the server, so it works at the restart. The variable and the add-on travel inside the machine image, which is rebuilt by itself because its key holds the release and the service file.
- **Plugin files on this box: not needed for this fix, and any order is safe.** The changed add-on does nothing without the variable. A normal update installs them before the restarts; by hand, restart the server, and copy the plugin files whenever convenient.
- Until a project's image is rebuilt, and for follow-ups on machines kept from before: the check works, the variable does not yet.

## The deviation
Three short commands from the server instead of one long one inside the machine: accepted. Same tries and waits, simpler to test. Its price is finding 2.

## Limits of the fix
It catches a login missing at start or wake. One that goes missing during a task still ends that round; the next round then works, which is what failed on 26 Dec. That reading of 26 Dec is likely, not proven.

## What I ran
- Related tests: on a throwaway machine, all tests of the coordinator's machines, runs and link, the own-server scripts, the server's workers and the Claude add-on: 633 tests, 628 pass, 0 fail, 5 skipped.
- With the new variable set for the test run itself (as on a cloud machine): the add-on's 131 pass.
- Broken on purpose: no check at wake, 3 tests fail; no variable in the service file, 1 fails; 429 refused, none fails (finding 4).
- `login-check.mjs` again on two real machines: 401 on all six tries, 0.31 to 0.39 s; Anthropic's words differ (`Invalid bearer token` without a rule, `OAuth access token is invalid.` with the made-up login). Both deleted.
- One real machine: a command to a paused machine wakes it. Deleted.
- Not repeated: the full check. main has not moved since the branch's base.

## Live check after the box update (lead)
1. **At once:** start one small Claude task on a cloud machine. In the server journal: `machine ready in …` for it, no `the model login is not added`, and the task finishes. This is the only proof that a good login passes.
2. **Follow-up on that task:** again `machine ready in …` (this time with `prepared`), and it finishes.
3. **After the project's image is rebuilt**, on a new machine: `/etc/systemd/system/manta-worker.service` contains `MANTA_CLAUDE_LOGIN_AT_EDGE=1`.
4. **For 7 days:** no `Invalid bearer token` or `x-api-key header is required` from a cloud task.

**Roll back when** step 1 or 2 shows `the model login is not added to this machine's calls (HTTP status 401, …)` and a second launch shows it too, with a login that works on the box. Then the check refuses healthy machines: revert the branch and update again. No data is at risk meanwhile, but every cloud task lands on this box, which is already overloaded.
**Don't roll back for** a single such line followed by the task running on the box: that is the fix at work. Keep its address: Anthropic's own means the call bypassed Freestyle; report that to Freestyle.
