# Owner review: notifications by judgment, Brief B

VERDICT: **SIGN OFF**, no blocking finding
COMMIT: `ee687a54`; read from `0c005228` (part A, signed off).
RAN: 1,183 related tests, all pass (700 server, 317 add-on, 166 screens). Throwaway probes: the notification wiring cut out of `index.mjs` and run on the real modules with a fake phone gateway; the news of the "Box" project; a routine run recovered late; stored files written by `746216b7` and read by this code; the add-on upgrade in a real OpenCode.
UNVERIFIED: full suite, typecheck and build (the lead runs them); a real phone; the whole server booted with this code.

## Checks

| Check | Result |
|---|---|
| Pushes the spec stops | Stopped: ready files, tasks' questions a chat hears, failed checks, update available, short rate limits |
| Question, no open led chat | One push from the box, recorded as notified, never repeated. A failed send is kept and tried again |
| Question of a tracker or routine task, chat open | No push; one post wakes the chat after 5 minutes |
| Frozen permission | Pushes, with a chat open too |
| Wiring in `index.mjs` | 6 of 6 probes pass |
| News of the "Box" project | Reaches Manta's own conversation |
| Stored files of the old version | The seen list, icon number and waiting notes written by the old code load; an old question isn't announced again. Checked on the request store, not on a full copy of a box's folder |
| Part A's points for B | 1 to 5 and 9 hold |

## Extra senders: all supported, now in spec §3.6

| Sender | Why |
|---|---|
| A task's refused `notify`, no chat open | §3.3: the call is not lost; with no chat there is no judge |
| "When there's news", routine with no project chat | §3.5 already said so |
| A no-chat run waiting for input, every setting | Work is stuck on the user |
| A routine's question under "Never" | Right: the setting covers reports, not work stuck on an answer |

## Add-on upgrade in place: PASS
From `746216b7`. Real OpenCode 2.6.7 with a scripted model and box: a lead chat on the old add-on, new files copied over, reload, same process, same chat. The lead's instructions, project briefing and running-work note were still there, the system text was unchanged, the 97 tools had the same names, and `notify` worked with its new `card` field. A second check in one process: the new copy reuses what the old one kept in memory; no field differs. Not run on another OpenCode version.

## Notes, none blocking
1. **A routine run that failed, then files findings late, tells no chat** under "When there's news". Probe: no push, no card; the old version pushed. The normal automatic recovery starts a new run, which gets its card. This needs the user to answer "Send the rest" on a run cut off partway. The report is in Ready. Fix if touched: decide the card again when a held run files its report.
2. **A routine notification that reaches nobody** is logged and not retried. It was the same before. The report stays in Ready and a failure stays red.
3. **A merge or settings approval card** no longer pushes by itself. The chat that asked is told the user was asked and can notify, but that reply has no reminder and no card id, unlike a question's. Worth adding if §6 shows missed ones.
4. A routine run that ends blocked with only findings the chat already knows posts no card. It shows in Needs you.
5. A run's line can say "Filed quietly" when the chat itself sent the push.

## Wording
"Manta decides when to tell you." is plain and true. "A ping follows Ping me." is true but reads oddly; "Ping me decides if you get a ping." is clearer. Optional.

NEXT: full check on A and B together, one merge, one update of server and add-on. The §6 count of missed questions is the live check.
