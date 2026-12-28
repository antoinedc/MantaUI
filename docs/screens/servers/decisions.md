# Settings → Servers: decisions (2026-12-25)

**Problem.** Someone hands off more work than their box can carry and has another Linux server. They need to put it to use without setting it up by hand,
and to know why it isn't being used. It works when a server goes from "I have one" to "Ready" with one pasted command.

| Decision | Instead of | Why |
|---|---|---|
| A section of its own, beside Box | A group on the Box page | That page already has "Remove server", which unpairs the box |
| Add opens a panel in the page | A dialog | The user leaves for a terminal and comes back to see the row arrive, so the list must stay visible |
| The two sentences come before the command | Under it, or behind a link | After copying, nobody reads on. No checkbox: that would be an unapproved step |
| Requirements shown before running | Only in the terminal | Saves a failed try on an ARM or small server |
| "Works once, until 14:32" | A countdown | Same fact, no moving digits |
| A new command replaces a used-up one | A "New command" button | No extra control; Add a phone already works this way |
| One line of readings | Bars per server | Manta chooses, so the user has nothing to compare; bars would suggest there is something to tune |
| The pill names the reason ("Low on disk") | "Not used" and a separate reason | The answer is readable at a glance |
| Full is grey; low, failed is amber; no contact, unsafe is red | Red for everything idle | Full is normal. Red means someone has to act |
| The clean-up command in a dialog that only Done closes | A note above the list | It is shown once; a stray click must not lose it |
| The intro names what doesn't run there | Leaving it out | Someone using only other models would add a server and see it idle for ever |

## Round 2: checked against PR 1 as built

| Found | Changed |
|---|---|
| A server gets its row when the command is used, before the install. If that fails, the row goes | Listed from its first call. Until then the panel says it is setting itself up. Not a "Setting up" row: it could vanish without a word |
| The first design said "was added" at that same early moment | Said only once the server has called |
| Right after the box restarts, no server has been heard: all would show "No contact", and Remove would cut a healthy one off | "Reconnecting" for up to a minute, without Remove |
| The clean-up command works on any joined server, so on the wrong "ubuntu" too | Both Remove dialogs say when it was added |
| A failed isolation check stops running tasks too, not only new ones | "it runs none" |
| Some refusals come after the download, and clean up after themselves | "leaves nothing behind" instead of "changes nothing" |
| A box on plain http outside Tailscale can't be called | "no https or Tailscale address" instead of "no public…" |

**Found while checking the built part (PR 1), round 1.** Work left on a removed, silent server is not kept for ever: once the server reaches the box and
learns it was removed, its tasks are stopped and deleted after 7 days. The confirmation says so.

**Only real use can settle:** whether people understand "root access" and "localhost" in the two sentences, and whether they look here or in the chat
when a task goes elsewhere.

**Checked:** the mockup in Chrome: every state in light and dark at 800 px for contrast (4.5:1) and sideways scrolling, a sample by eye at
800 to 1280 px, and Add, renew, join, Remove, failed cleaning and no contact played through. Inter and JetBrains Mono aren't installed here, so
the check ran with fallback fonts; the app bundles both.
