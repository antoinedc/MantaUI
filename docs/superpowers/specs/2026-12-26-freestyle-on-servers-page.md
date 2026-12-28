# Settings → Servers: Freestyle, with usage and cost

Status: design v4, approved by the user on 27 Dec ("Build it as shown"). Desktop only.
Mockup: `docs/screens/servers/freestyle-mockup.html` (wins on looks and wording). Add and Remove stay as in `docs/screens/servers/`.

Since 28 Dec (asked for and approved by the user) the page also sets three limits: tasks at once on the box's row, and dollars a day and machines at
once on Freestyle's panel (`settings/LimitField.tsx`, `server/freestyleLimits.mjs`). That replaces "nothing to press" for these three only.

**Problem.** Someone who pays for cloud machines can't see in the app whether they are used, what they cost or how much agent work that
bought. It worked when they can answer that at a glance on this page, without asking Manta.

**In:** the servers' list, and under it a Sandboxes section with one panel per provider that holds its usage and cost. **Out:** any button, setting or
collapse control for a provider, a second provider, the choice between providers, totals over providers, a separate usage block, a chart, iPhone.

## The page
The page keeps its name, **Servers**. Search also finds it by "sandbox", "Freestyle", "usage" and "cost".
The lead with Add server on its right, the servers' list, then **Sandboxes** (`wm-group-h`), the only heading inside the page.
> Handed-off tasks that use a Claude model can run on any of these. Chats, routines and other models stay on your box.

- **Order:** the box, the servers as today; in Sandboxes, providers by name. The page says nothing about which one Manta tries first.
- Under the lead, only when there is something to say: the status line, the reason Add server can't be used, the Add panel. All as built.
- **Box and own servers:** the rows as built, with their readings (tasks running, processor, memory, disk). No cost: Manta doesn't know it. The lines
  under Ready and Full go: the box's "Your chats run here…" and "New tasks wait here…", a server's "New tasks go elsewhere until one of these ends."
  Every other line and Remove stay, also "The last update didn't work…" under a Ready server.

## A provider's panel
A card of its own, always open, with nothing to press. From top to bottom:
| Part | Content |
|---|---|
| Name line | Freestyle · pill |
| Reading | "8 of 16 running" |
| Figures, at the right | Cost "$68.20" (since 24 Dec) · "270 h" agent hours · "$0.25" per agent hour |
| State line | Only when the pill doesn't say it all (table below) |
| Usage by day, left | Day, Cost, Hours, Per hour. "Today (limit $60)" first, at most 7 days |
| Unsaved work, right | "15 tasks with unsaved work" (`text-warn`), Deleted on; task and project, the five that go first. Left out at 0 |
| Last line | Each sandbox: 2 cores, 4 GB memory, about $0.13 an hour. Costs are from list prices, not an invoice. |

- **Period of the three figures:** "since 24 Dec" until there are 30 days of history, then "last 30 days", today included. On the first day "since 14:05 today".
- Hours: whole, also 0; one decimal below 10. Cost per hour: "—" below 1 hour. "Hours" is read out as "Agent hours".
- **Today's spend against the limit** stands in the Today row, once. Without a day table (nothing ran yet, the first day, usage can't be read) it is a
  reading instead: "$14.10 of $60 today". On the first day the table would only repeat the figures, and the limit also counts what was spent before the
  update. When `off`, the row says only "Today".
- `ready` and nothing ever ran: "Nothing has run here yet" in place of the figures. Usage can't be read: no figures and no day table.
- **Under the unsaved tasks:** "10 more later. To keep one, ask Manta to continue the task." The first sentence only above five; for one task "To keep it, …".
  When `off`: "To keep one, save the key again, then ask Manta to continue the task." Deleted today: the time only. A sandbox that couldn't be checked counts too.
- With only one of the two tables, it takes the full width.
- A panel that is `off`, `no_address` or `unknown` and has no usage: name line and state line only.

**States**, the first that applies (NAME and KEY are the provider's):
| `state` | When | Pill (tone) | Line |
|---|---|---|---|
| `off` | No key | Off (quiet) | To turn it on, save your API key in Settings → Secrets as `KEY`. It starts with a limit of $5 a day. |
| `off`, has usage | No key any more | Off (quiet) | Save the key again in Settings → Secrets as `KEY` to turn it back on. |
| `off`, `why: "settings"` | Turned off in `workers.json` | Off (quiet) | Turned off in your box's settings. Ask Manta to turn it on. |
| `no_address` | Key saved, no address a sandbox can reach | Can't be used (warn) | Your key is saved, but your box has no public address that sandboxes can reach. |
| `unknown` | The coordinator doesn't answer | Not known now (warn) | Your box can't read what NAME is doing right now. |
| `switching` | A changed key isn't in use yet | Changing key (run) | New tasks go elsewhere until the new key is in use. |
| `key_refused` | The account is paused as "refused" | Key refused (danger) | New tasks go elsewhere. Save a working key in Settings → Secrets as `KEY`. |
| `unreachable` | The last call got no answer | No contact since T (danger) | New tasks go elsewhere. Manta keeps trying. |
| `account_full` | The account is paused as "full" | Account limit reached (warn) | NAME gives your account no more sandboxes. New tasks go elsewhere. Manta tries again at T. |
| `full` | Running ≥ the limit | Full (quiet) | none |
| `daily_limit` | The placement check says no for money | Daily limit reached (warn) | The running tasks could use up today's $60. New tasks go elsewhere for now. A new day starts at 01:00. |
| `ready` | Otherwise, idle or running | Ready (ok) | none |

- `off`, `no_address` and `unknown` show no reading and no limit. All others do, also with no contact: they are the box's own records.
- With a key file written by hand in `workers.json`, `key_refused` ends with "Replace the key in the file your box's settings name."
- `daily_limit` uses the same sum as placement (what running sandboxes could still cost, plus the next one), so it can show before $60 is spent.
- An unknown state from a newer box: "Not taking tasks" (warn), "New tasks go elsewhere."
- **Older box:** no `sandboxes` in the answer. Under the Sandboxes heading: "Update your box to see sandboxes here" (`UpdateBoxNote`).
- **Loading:** the list as built, and one skeleton panel under Sandboxes. **Couldn't load:** the error as built, without a Sandboxes section.

**More providers later:** one more panel each, same layout. The mockup's "LATER" state shows three; two are invented. Nothing in the app may mention a
provider that doesn't exist.

## Building it
- Reuse `RowText`, `StatePill`, `wm-card` (one per provider) and `wm-group-h`. No new tokens.
- Below 600 px of panel width (container query) the figures move under the reading and the two tables stack. That is the case at the smallest window, 800 px.
- Guides: `size-aware-styling`, `responsive-table` (semantics only: the columns fit at 340 px).

## What the box must record and send
**Record (new), kept per provider:**
1. **Agent hours per UTC day.** For each task's sandbox: from the moment its worker is ready until its result, cut at midnight UTC and at its own time
   limit, as cost is. A wait for the user's answer counts. Starting up, preparing projects and paused time don't.
2. **Cost per UTC day, for 30 days.** Today days older than 7 are deleted. Keep cost and hours together in a ledger of their own,
   `{ [providerId]: { from, days: { [day]: { usd, hours } } } }`, so the one the daily limit reads stays untouched. Days older than 30 can go.
3. **When each provider's ledger began** (`from`). Cost and hours start at the same moment. Earlier days aren't filled in.
4. **Since when a provider doesn't answer**, cleared by the next answer.

The ledger survives a change of key and a restart, and works after an update with nothing done by hand.

**Send:** `servers:list` gets an optional list. Today it holds one entry, Freestyle.
```ts
sandboxes?: {
  id: string; name: string; secret: string;   // "freestyle", "Freestyle", "MANTA_FREESTYLE_KEY"
  state: "off" | "no_address" | "unknown" | "switching" | "key_refused" | "unreachable" | "account_full" | "full" | "daily_limit" | "ready";
  why?: "settings"; keyFile?: true;           // off; key_refused
  since?: number; until?: number;             // unreachable; account_full
  running: number; maxRunning: number;        // as the limit counts them
  todayUsd: number; dailyUsd: number;
  each: { cores: number; memoryGb: number; hourUsd: number };  // of a sandbox started now
  usage: { from: number; days: { day: string; usd: number; hours: number }[] } | null;  // last 30, open ones included; null: can't be read
  unsaved: { count: number; first: { title: string; project: string; deleteAt: number }[] };  // at most 5, soonest first
}[];
```
- The app adds up the days; the box sends no totals. A day starts at midnight UTC for every provider.
- The name, the secret's name, the limits and the prices come with the entry, so the page's code holds no provider's name. That is all the generality
  needed: no registry, no plug-ins, no abstract provider settings. Placement, limits and the state files stay as they are.
- Counts and codes, never sentences or file names. Never the key, a sandbox's id or an error's text.
- Reading this part must not hold up or fail the list: after a short wait the entry is `unknown`, and the servers still show.

## Acceptance
- At 1280 px, one own server plus Freestyle with 3 days and 15 unsaved tasks: the page from its title to its end is at most 600 px high and fits the default
  window (900 px) without scrolling.
- Everything about a provider is visible without a click; no figure stands there twice.
- Each row of the states table, from a fixture, shows its pill, line and reading (or none), with no button.
- A fixture with three providers: three panels, by name, each with only its own figures. No provider's name is written in the page's code.
- Ledger: a run across midnight UTC is split between two days; two agents for one hour give 2 h; a sandbox past its time limit stops counting; preparing a
  project adds cost and no hours; a restart in the middle of a run loses and doubles nothing; day 30 is still there; two providers never mix.
- Over one full day on the user's box, agent hours are within 5% of the hours worked out from the task records.
- The daily limit behaves exactly as before.
- 0, 1, 5 and 15 unsaved: nothing; the singular words; five names; five and "10 more later".
- The coordinator stopped: the page still lists the box and the servers.
- The 30-second refresh updates the figures without moving focus or announcing them.
- Tables have a caption, column and row headers.
- Light and dark, 800 and 1280 px, nothing scrolls sideways.
- Must keep: Add server, Remove and every problem state of the servers; the `manta-servers-*` classes.

## New concepts
| New | Asked for? | Value | To build |
|---|---|---|---|
| Sandboxes section, one panel per provider | Yes | Everything about a provider in one place | `sandboxes` in the list, one panel component |
| Cost, up to 30 days | Yes | What it costs | Ledger 2 and 3 |
| Agent hours, cost per agent hour | Yes | What the money bought | Ledger 1 |
| Names of tasks with unsaved work | Yes (v4) | You can ask for the work in time | Titles from the task records |

No decision is open besides approving the mockup.
