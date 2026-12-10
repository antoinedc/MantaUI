# History of the cacheTtl setting (BET-1334 / BET-1336)

Background and history, moved out of the root AGENTS.md with the text unchanged. Not loaded into any session: read it only to learn why something is the way it is.

<!-- from "## Chat-mode windows" -->

**History note:** BET-1334 deleted this setting and replaced it with a TTL
measured from the message ledger, on the reasoning that it asked users to
guess another program's internals. That reasoning applied to the OLD
display-only control and no longer holds — the control now SETS those
internals rather than guessing them. BET-1336 reverted that removal and wired
the control for real; do not re-remove it without a way for a user to actually
choose a 1-hour cache.

