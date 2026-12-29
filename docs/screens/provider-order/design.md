# Provider order for Manta's own work

Mockup: `docs/screens/provider-order/mockup.html` (open it in a browser; the purple bar picks the situation, save result, window and theme). The situation bar and the "Proposals" below are not part of the product.
Plan it draws: `docs/superpowers/specs/2026-12-29-no-auto-model.md` §5. Status: **approved by the user ("Build it as shown", in Background work); built in `src/renderer/settings/ProviderOrderCard.tsx`.**

**Problem.** The box owner doesn't trust a hidden choice of model. They need to say which subscription Manta uses first for its own work, and see which model that gives. Worked when they can answer "what checks my agents right now, and why that one?" from one page.

## Where it sits
Settings → **Background work**, above the budget. Desktop only.
- That page already covers what Manta runs by itself and what it may spend. Order, resulting models and spending limit belong together: moving a pay-per-token provider up can cost money, and its daily cap is on the same page.
- Not Accounts: it also lists providers that aren't connected, its rows are tall (meters, seats), and an order there would read as applying to chats too.
- Not Models: that page is what the user picks for themselves.

Two groups are added, **Provider order** and **Which model does what**. The existing card is unchanged and gains the heading **Budget**.

## Concepts
| Concept | Exists? | In this design |
|---|---|---|
| Provider order | **New, asked for** | Stored list, plan §5 (`providers:order-list` / `-save`) |
| Which model does what | **New, asked for** | Read-only, computed by the box |
| Skipped provider | Derived | The provider's existing state, plus what ends it |
| Budget, Summary model, "Sub" tick | Exists | Unchanged |

No stored "new provider" mark: a new one is simply last, and the line under the list says so.

## States
| State | What shows |
|---|---|
| Several | Numbered rows with ↑ ↓; first ↑ and last ↓ disabled |
| Order never set | Same, with "You haven't changed the order yet, so subscriptions come first." |
| One provider | The row without arrows, and why |
| None connected | One card for the whole page, replacing today's empty sentence |
| At limit, signed out, no credit, not responding, nothing ticked | The row keeps its place, with a state pill and what ends the skip |
| Newly connected | Last row |
| First has no strong enough model, or only stronger ones | The next provider's right-sized model, with the reason under those jobs |
| Lighter model than usual | The model, with that said under those jobs |
| Nothing fits | Pill "No model now", the jobs and the reason |
| Loading / couldn't load | Placeholder / error with **Try again**. The budget still loads on its own |
| Older box | Neither new group is drawn, and no "Budget" heading |
| Saving | Arrows off, model list dimmed until it is read again |
| Save failed / list out of date | The list goes back (or is reloaded), with the sentence under it |

## Wording
| Where | Text |
|---|---|
| Intro | For each job, Manta uses the first provider in your list with a model of the right size. If none has one, it uses the next stronger model available. |
| Intro, emphasised | Your chats, tasks, agents and routines keep their own model, whatever the order. |
| Row, second line | Subscription / Pay per token (`unknown`: leave it out) |
| at-limit | Plan limit used up · resets in 2h10m — skipped until then. No known reset: "Plan limit used up — skipped until it resets" |
| signed-out | Sign-in expired — skipped until you sign in again under Accounts |
| no-credit | Out of credit — skipped until you add credit |
| unavailable | Not responding — skipped until it answers |
| no-model | No models to use — skipped until one is ticked as Sub under Models |
| Under the list | A provider you connect later joins at the end. / You haven't changed the order yet, so subscriptions come first. / Only one provider is connected, so there is nothing to put in order. |
| Saved | Saved |
| Save failed | Couldn't save the new order: the box didn't answer. The list is back to how it was; try again. |
| Out of date | Not saved: the providers changed since you opened this. This is the current list; make your change again. |
| Saved, models not re-read | Saved, but the models below couldn't be read again. They update when you reopen this page. |
| Not strong enough | OpenCode Go comes first but has no model strong enough. (`context`: "… but has no model that can read enough at once.") |
| Only stronger | Claude comes first but only has stronger models than this work needs. |
| Model at its limit, provider fine | Claude comes first but its model for this work is at its limit. |
| Model down, provider fine | Claude comes first but its model for this work isn't available right now. |
| Same, and nothing else fits | Claude's model for this work is at its limit. No other provider has one it can use now. Manta doesn't do this until one is back. |
| Weaker | A lighter model than this work normally gets. No provider has a stronger one it can use now. |
| Nothing strong enough | None of the providers it can use now has a strong enough model. Manta doesn't do this until one has. |
| All skipped | Every provider above is skipped right now. Manta doesn't do this until one is back. |
| Under the models | Titles, handoffs and summaries use the Summary model, set under Models. |
| Skipped, out-of-date list not read | Not saved: the providers changed since you opened this, and the current list couldn't be read. Reopen this page to see it. |
| Nothing reads enough | None of the providers it can use now has a model that can read enough at once. Manta doesn't do this until one has. |
| None connected | No model providers are connected yet. The order, the models and the budget appear here once you connect one under Accounts. |
| Screen reader | ChatGPT moved to position 1 of 4 |

Job names are the plan's, unchanged. State words are the ones Accounts uses (`providerHealthLabel.mjs`, `accountsCopy.mjs`).

## Reused
- **Research sources:** numbered row, `IconButton` arrows, `moveSource` (make it generic), `moveAnnouncement`, `saveFailure`, whole-list save with `version`, focus handling. Difference: the save message goes **under** the list, so a second press doesn't land on another row because the list shifted.
- **Settings:** `GroupCard`, `StatePill`, `Button`. No new component style except the two-column model row (one column when the panel is under 440 px).
- **Left out:** `ProviderTile`. Claude and ChatGPT both get a "C" in the same colour, so it can't tell them apart.

## For the build
- Group `work` rows by model, `weaker` and reason. Order: jobs needing the strongest model first. Name a passed-over provider under a job for `not-strong-enough`, `only-stronger` and `context`, and for a limit or failure of its model alone (its row is then `ready` and says nothing). When the whole provider is skipped, its row says why and the job doesn't repeat it.
- `work[].last` is not in the contract.
- Paused background work has no field of its own: the budget's "paused" lines are enough.
- Settings search: "provider order", "priority" and "subscription" should find this page (`backgroundWorkCard` help text).
- Keyboard: Tab to an arrow, Enter or Space. Focus stays on it, or goes to the row's other arrow at an end. One announcement per move. Targets are 28 px in the mockup; `IconButton`'s 24 px is fine.
- Guides: `dynamic-sort` (move existing rows, announce once), `drag-and-drop` (visible move buttons, focus at the ends), `size-aware-styling`, `accessibility`.

## Accept when
1. Moving a provider saves at once, says so, and the model list follows without a reload.
2. A skipped provider keeps its place and says why and until when.
3. A failed save restores the previous order and says so.
4. The page has no model picker, toggle or confirmation beyond today's budget controls.
5. At 800 px nothing scrolls sideways, in light and dark.

## Decided
1. **First provider has only a stronger, dearer model than a job needs:** Manta tries the next provider (`only-stronger`).
2. **Place:** Background work.

## Proposals, not approved and not drawn
- Links to Accounts from a signed-out row and from the empty page. Today it's text only.
- A one-line pointer in Accounts, for people who look for the order there.

## Checked
Rendered in Chrome on 29 Dec 2026: 15 situations × light and dark × 1280 and 800 px, no sideways scroll and no script errors. Clicked through: moves by keyboard and mouse, the three save problems, Try again. Not checked in the app itself; Inter wasn't installed here, so text was seen in a fallback font.
