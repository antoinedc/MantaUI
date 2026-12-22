// git run by the box, in a folder an agent could have written to, must not run what the agent planted there (agent-isolation
// spec 2026-12-17, FR-009 / US-4): no hook, no fsmonitor program, no external diff, no textconv driver runs as the owner.
//
// Every git the server starts takes its argv through `hardenGitArgs`: the box's own runner (gitExec.mjs), the tmux helper when it
// is asked to run git, the long network helper (local.mjs), and the few modules that spawn git themselves.
//
// What this covers: hooks (`core.hooksPath` pointed at nothing), `core.fsmonitor`, and the diff programs of diff/log/show
// (`--no-ext-diff --no-textconv`, which beat both `diff.external` and any `diff.<driver>.textconv`), and blame's textconv.
// What it does NOT cover (spec gap, listed in the hand-over): clean/smudge/process filters named in a repository's own settings
// and attributes. A command-line `-c` can't switch off a filter by a name it doesn't know, and turning attributes off would
// change what a checkout contains for projects that rely on a filter (git-lfs).

export const HARDENED_GIT_CONFIG = Object.freeze(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"]);

// the switches for the subcommands whose output goes through diff.external / textconv (blame only has textconv)
const NO_DIFF_PROGRAMS = ["--no-ext-diff", "--no-textconv"];
const OFF_SWITCHES = new Map([
  ["diff", NO_DIFF_PROGRAMS],
  ["log", NO_DIFF_PROGRAMS],
  ["show", NO_DIFF_PROGRAMS],
  ["blame", ["--no-textconv"]],
]);

// options that take their value as the NEXT word (`--git-dir=X` is one word and needs no skipping)
const VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

/** Index of the subcommand in a git argv: the first word that is not an option, skipping the value of the options that take one. */
function subcommandIndex(args) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (VALUE_OPTIONS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return i;
  }
  return -1;
}

/** `args` with the safe settings in front and the diff programs switched off for the subcommands that would run them. */
export function hardenGitArgs(args) {
  const argv = Array.isArray(args) ? [...args] : [];
  const at = subcommandIndex(argv);
  if (at >= 0) argv.splice(at + 1, 0, ...(OFF_SWITCHES.get(String(argv[at])) ?? []));
  return [...HARDENED_GIT_CONFIG, ...argv];
}
