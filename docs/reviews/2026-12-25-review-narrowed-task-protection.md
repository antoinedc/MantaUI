# Review: what background tasks may read of a service, and shared secrets for tasks without a shell

**Merge: yes.** Reviewed `951943ad` (with `a1d930c4`) against its merge-base `20dc9dee`. No blocking finding.
The branch is 6 commits behind `origin/main` (`404d0849`) and merges without a conflict; the merged result was not run.

## The five questions

1. **Can a command main refuses now run and reveal something?** Only through a wildcard, and that opens nothing a task couldn't reach on main.
   - 334,574 single commands (every ASCII character but NUL and the recorder's two separators, extra options, tabs, new lines, expansions,
     wildcards) were judged by both rule sets; 17,392 went from refused to allowed. Each ran in bash with a fake `systemctl`: in an ordinary
     folder none passed anything but the allowed arguments.
   - In a folder with files named `-pEnvironment` and `--property=Environment`, 21 wildcard spellings passed that option. Same on the real
     OpenCode program. It does need such a file. On main a task already reaches the same data with a small script (run on both versions).
   - Joined commands, substitutions, redirects, assignments and continuations were refused on the real program.
2. **Later denies still win:** yes. Protected files, the secrets folder, `sendmail`, a project page entry at Ask and at Never, and a merge joined
   to an allowed read. Apart from the new rules and the removed exception, the rule list has the same entries as main.
3. **`hasShell`:** right for every ruleset built today: worktree agent, approval card, both routine kinds (yes); read-only agent (no).
   The Architect and trials pass `noSecrets` and stay fully denied. Launch and resume both pass the base; a task for another machine gets the
   ruleset built at launch (from reading the code). With main's rules the real program gave a read-only agent the shared secret's value; now it is offered no shell.
4. **A task given only some commands:** no code creates one. A person can, by editing a task's approval card (say `git *` instead of
   everything). That task then can't use a shared secret, e.g. `git push` with a token read from the secrets folder. Plain `git` still runs.
5. **`matchKinds`:** no protected-file, environment or secrets violation was lost in 18,720 combinations with an allowed read. See note 2.

## Notes (none holds up the merge)

1. **Wildcard unit names** (`autonomy.mjs:190`), MEASURED, security, lowered. Weighing: rare (needs a file named like an option) / a
   service's environment, already reachable by script / no small fix, OpenCode's patterns can't name a literal `*`. Passes as is: recorded as an
   honest limit in the real-program test.
2. **A refused merge inside brackets is not named in the report** (`autonomy.mjs:558`), MEASURED. `( gh pr merge 3 && <allowed read> )` was
   reported on main only because the read beside it was. The pattern gap itself is older (INFERRED). The merge is still refused. Weighing: rare / a missing line in a
   report / small. Passes as is.
3. **Nothing tested that launch and resume pass the base** (`delegate.mjs:3901`, `:8368`), MEASURED. Dropping it failed no existing test in the
   two files run, and the default then counts as "has a shell", which reopens the hole. Weighing: a later refactor / the closed hole returns
   silently / one test. Cleared: the test is in this commit and fails for either omission.

## Added

- `delegateV2Jobs.test.mjs`: a read-only task gets no shell allow at launch or on resume.
- `autonomy-rules.e2e.mjs`: 12 refused forms on the real program, and the wildcard limit as information.

## What ran (two throwaway VMs, deleted by the runner)

- `autonomy.test.mjs` 51/51; delegate, delegateV2Jobs, delegateQueue, delegateRemote, agentTrials and routines tests 1118/1118; typecheck clean
  on the reviewed code; eslint clean on the touched files.
- `autonomy-rules.e2e.mjs`: 97/97 with the added cases. With main's rules, 5 checks fail (3 state reads, 2 read-only agent).
- Test of the tests: 8 rule and wiring changes, all caught (the two wiring ones only by the added test). Of 16 characters in the unit-name list,
  removing any one of 8 (new line, backtick, `/`, `(`, `)`, `;`, `&`, `|`) fails no unit test. Not a finding: OpenCode splits on most of them or
  another entry covers them.
- Not run: the full suite (as asked), a real `systemctl`, a real task on another machine.
