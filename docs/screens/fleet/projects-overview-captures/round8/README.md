Round 8 captures of the built Fleet → Projects overview (spec §13: title, short summary, More details; a Quiet project with only scheduled
work). Demo data (`?demo&state=agents&desktop&scenario=busy|waiting|quiet`), taken from a Freestyle VM build with Playwright's bundled
Chromium: `projects-<scenario>-<width>-<light|dark>-<closed|open>.png` at 1280 and 900 px.

- `closed`: More details collapsed (the page's default). `open`: every More details opened.
- `busy` / `waiting` show the title, short summary and bullets of Manta, Tenanture and Capo; Leasebot, with only a routine and a scheduled
  task, is a Quiet line showing its written title (in all three scenarios; `quiet` has no section at all, so no `open` capture).
- No sideways scroll (page and column) and no script errors in any of the 20 captures (checked in the capture run).
