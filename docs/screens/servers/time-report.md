# Where sandbox time goes: design note (28 Dec 2026)

Status: waiting for the user's approval. Mockup: `time-report-mockup.html`. Nothing is built.

**Problem.** Someone who hands tasks to sandboxes can't see what the time is spent on, or what a task is doing right now.
It worked when they can name the biggest part, overall, per project and in one task, without asking Manta.

**Place.** Settings → Servers, a group of its own under Sandboxes. One report for all providers, because the question is about the work,
not about who rents out the machine. Cost and agent hours stay in each provider's panel.

## What it shows
1. **Overall:** five parts, each with a bar, a share and hours. One line says what is in Other.
2. **By project:** one row each, most time first, the biggest part in bold. A blue dot and "2 running" when tasks run.
3. **Open a project:** its 10 latest tasks, the running ones first, with start, time and biggest part.
4. **Open a task:** its shares, then what ran, in order, each bar placed where it happened within the task.

The only interaction is opening and closing a project or a task. Several can be open at once.

## The five parts
| Shown | Holds | Overall |
|---|---|---|
| Tests | tests | 61% |
| Model | model working | 16% |
| Git | git (kept apart: it is 24% in one project) | 5% |
| Builds | builds only; small, but the user named it | 1% |
| Other | unsorted commands 10.6%, waiting 2.1%, type checks and lint 1.8%, files and other tools 1.2%, between steps 0.4%, installs 0.3% | 16% |

Tests, Model, Git, Builds, Other is the order everywhere. Rounded shares can add up to 99% or 101%.

## Steps of a task
- A command gets a row of its own from one minute, or from 2% of the task's time when that is longer. Everything between is one row,
  "Model working", which names its larger short commands. Without this a task has up to 500 rows.
- The same kind again within a minute is one row with "3 runs". The command running now always has its own row.
- A pause over 2 minutes is a grey row, "Nothing recorded, not counted".
- Only the kind of command is shown, never its text.

## Reused, and new
| Part | From |
|---|---|
| Heading, card, hairlines | `wm-group-h`, `wm-card` |
| Bars | `wm-meter-bar` |
| Type and lines of tables | `wm-sandbox-table` |
| Running | the sidebar's blue pulsing dot |
| Hours, times | `agentHours`, `formatTimerDuration`, `serverTime` |
| Older box, loading | `UpdateBoxNote`, the skeleton rows |
| **New:** rows that open in place | A button with `aria-expanded`, as in `StepsLine`. Lists rather than tables, so no table sits in a table |
| **New:** a bar placed within the task | `wm-meter-bar` with a start. Nothing existing shows order and length together |

No new tokens or colours.

## States
| State | What is seen |
|---|---|
| Normal | As above. "Since 24 Dec" until there are 30 days, then "last 30 days", as in the panel |
| Running | Dot on the project and the task, "Tests, running for 4m"; in the steps, "Running now" |
| No task yet | One sentence that says what will be here |
| One project | Its row is open from the start |
| Many projects | All rows; long names wrap |
| More than one provider | The same report; each task names its provider |
| Loading | One skeleton card |
| Can't be read | "Your box couldn't read this just now. It tries again by itself." The rest of the page stays |
| Older box | "Update your box to see where sandbox time goes" |

No provider set up and nothing ever ran: leave the group out. (Not drawn: there is nothing to see.)

Narrow: under 600 px of card width the task rows stack, under 420 px the project rows too; each figure then carries its own label. The app's smallest window is 800 px;
the phone width is there because it was asked for.

## New concepts
| New | Asked for? | To build |
|---|---|---|
| Time by part, overall and per project | Yes | A label per command, and a small summary per task |
| Steps of a task | Yes | The same labels, kept in order with start and end |
| What runs now | Yes | A command that has started and not ended counts up to now |

## Real and not real
- **Real:** overall figures; hours and shares per project; start, time, shares and steps of every task shown, running ones included, read from the
  box's task records on 28 Dec at 17:44; cost and agent hours of the Freestyle panel; task names in mantaui.
- **Not real:** task names in the other projects (this repository is public, theirs are not); the provider's two limits and the box's readings;
  everything in the states One project, Many projects and Two providers that the bar marks "Example".
- **Derived:** per project only the main parts were computed. Where builds were not among them the mockup says "<1%", and Other is what remains.

## For whoever builds it
- Never read the task records on the server's main thread: a summary per task, kept as it goes.
- Say "about" and keep the closing note. The report counts a little less than agent hours, and the two may start on different days at first.
- The refresh every 30 seconds must keep what is open and the focus.
- Guides: `size-aware-styling`, `accessibility`, `responsive-table` (labels at narrow width).

## Left out
- Starting a sandbox: 7 s typical, under 2 h in total. Too small to change the picture, and it would need new recording.
- Anything by day: not computed.
- A comparison of providers, filters, sorting, export, and a way to reach tasks older than the 10 latest: not asked for.
