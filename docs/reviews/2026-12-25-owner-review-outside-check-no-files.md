# Owner review: the outside check opens no files (#712, #565, round 5, 2026-12-25)

```
VERDICT A: SIGN OFF. Safe to merge with recovery off.
VERDICT B: the outside check holds nothing back any more. #712 can close when this is merged.
COMMIT: 340d2ded (one code commit on fbc1ebc308)
UNVERIFIED: full suite and typecheck (Dev's report); the live check's model against the one measured
```

## Findings
None blocking.

**Merge note:** 340d2ded conflicts with today's main (9be6d316) in `delegate.mjs`. The conflict comes from the earlier recovery commits, not this one. It merges cleanly into `ship-565-incomplete-records` (6254f5f2), where that conflict is already resolved and the incomplete-record mark is kept.

## Byte comparison: passed (no model calls)

| Compared | Result |
|---|---|
| Prompt built by the new code from the 80 stored records, against the 80 measured prompts | 80 of 80 identical, 2,017,575 bytes |
| Full path from raw calls to prompt, measured code against new code, on 80 newly generated records | 80 of 80 identical |
| Stored first replies read by the new reader, against the measured reader | 80 of 80 the same answer; 0 misses in 60 |
| The live secret scanner run over the 80 stored records | 0 changed (it did remove a planted fake key) |

- The raw calls of the measured records were not kept, only their cleaned text. That is why the second row uses new records. The code that picks and cleans the calls is also unchanged in the diff.
- SHA-256 of the 80 prompts in order: `1eccd195785dad073d42fa87a155c5d06727192a12ef863d9b2842278a9504cf`.
- The runner sends the prompt whole: this kind of job has no size budget.

## Other checks
- **"file" in the reply format:** harmless. 6 of the 80 measured replies named a file. They were "unknown" in the measurement too, so the count already includes them. The effect is a question, never a repeat. Keep the wording.
- **No other way to files:** the check always starts in the home folder with everything denied. On the real pinned OpenCode the model was offered 0 tools, and shell, edit, read, search and listing were refused. File mentions in the prompt (`@send.log`, a file link, an inline command) did not bring the file's content in.
- **One ask:** "unknown" is final. Only a check that could not run is tried again, within 10 minutes.
- **Leftovers:** the folder `routines.mjs` passes to the gate is ignored there; the same value is still used a few lines later. Some tests and one script pass ignored arguments too. No fix round.

## Tests run by the owner, on 340d2ded: all pass

| Tests | Passed |
|---|---|
| Recovery, 7 files | 227 |
| Tasks: remote, auto-resume, lost runs | 177 |
| Tracker engine | 317 |
| Routines | 250 |
| Lost machine, real worker | 5 |
| Background runner and budget, 5 files | 167 |

## Still to do before the switch (brief 7, not this check)
Its last commit adds `failure-recovery-1` to the expected list and the master registry, and the full suite runs once with recovery on.

## After the switch
As in round 4: read the first ten outside checks in the log. No fresh start may follow anything but "none"; compare the model used with the measured one.
