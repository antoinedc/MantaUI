// Which forge merge commands a shell line holds, for the raw-command refusal only (agentMerge.mjs; the rules for tasks in
// autonomy.mjs have their own, coarser split). Text that merely mentions one is not one: quoted words, comments and heredoc bodies.
// Best effort by design: a script, an alias or `bash -c '…'` isn't looked into.

import { normalizeRemote } from "./knowledge/identity.mjs";

// per CLI: the words of its merge command, and the flags whose next word is their value (never a flag or a pull request itself)
const CLIS = Object.freeze([
  { cli: "gh", words: ["gh", "pr", "merge"], short: "AbFtR", long: ["--author-email", "--body", "--body-file", "--subject", "--match-head-commit", "--repo"] },
  { cli: "glab", words: ["glab", "mr", "merge"], short: "mR", long: ["--message", "--squash-message", "--sha", "--repo"] },
]);
const NOTHING_MERGED = new Set(["--help", "-h", "--disable-auto"]);

/**
 * The simple commands of a shell line, each as its words. Quoted text stays inside its word, comments and heredoc bodies are
 * dropped, and `$( … )` is read as the commands it runs, also inside double quotes.
 */
function shellCommands(line) {
  const text = String(line ?? "");
  const commands = [];
  let i = 0;

  function skipBody({ tabs, end }) {
    while (i < text.length) {
      const nl = text.indexOf("\n", i);
      const row = text.slice(i, nl < 0 ? text.length : nl);
      i = nl < 0 ? text.length : nl + 1;
      if ((tabs ? row.replace(/^\t+/, "") : row) === end) return;
    }
  }

  // one command list, up to `closer`
  function read(closer) {
    let words = [];
    let word = null;
    let heredocs = [];
    const add = (s) => void (word = (word ?? "") + s);
    const endWord = () => {
      if (word !== null) words.push(word);
      word = null;
    };
    const endCommand = () => {
      endWord();
      if (words.length) commands.push(words);
      words = [];
    };
    const substitution = () => {
      i += 2;
      read(")");
      add("$()");
    };
    while (i < text.length) {
      const c = text[i];
      if (c === closer) {
        i++;
        break;
      }
      if (c === "\\") {
        if (text[i + 1] !== "\n") add(text[i + 1] ?? "");
        i += 2;
      } else if (c === "'") {
        const end = text.indexOf("'", i + 1);
        add(text.slice(i + 1, end < 0 ? text.length : end));
        i = end < 0 ? text.length : end + 1;
      } else if (c === '"') {
        i++;
        add("");
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\") {
            add(text[i + 1] ?? "");
            i += 2;
          } else if (text.startsWith("$(", i)) substitution();
          else add(text[i++]);
        }
        i++;
      } else if (text.startsWith("$(", i)) substitution();
      else if (c === "(") {
        endCommand();
        i++;
        read(")");
      } else if (c === "#" && word === null) {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (text.startsWith("<<<", i)) {
        add("<<<");
        i += 3;
      } else if (text.startsWith("<<", i)) {
        // a delimiter is quoted or starts with a letter, so `1<<2` is no heredoc
        const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([A-Za-z_][^\s;|&<>()]*))/.exec(text.slice(i));
        if (m) heredocs.push({ tabs: m[1] === "-", end: m[2] ?? m[3] ?? m[4] });
        else add("<<");
        i += m ? m[0].length : 2;
      } else if (c === "\n") {
        endCommand();
        i++;
        heredocs.forEach(skipBody);
        heredocs = [];
      } else if (c === " " || c === "\t") {
        endWord();
        i++;
      } else if (c === ";" || c === "|" || (c === "&" && text[i - 1] !== ">" && text[i + 1] !== ">")) {
        endCommand();
        i++;
      } else add(text[i++]);
    }
    endCommand();
  }

  read(null);
  return commands;
}

/** A repository as named to the CLI (`[host/]owner/repo`, a URL, a pull request's URL), lowercased; null when it can't be told. */
function repositoryNamed(value) {
  const bare = String(value).replace(/\/(?:pull|-\/merge_requests|merge_requests)\/\d+.*$/, "");
  const id = /:\/\/|@[^/]+:/.test(bare) ? normalizeRemote(bare)?.id : /^[\w.-]+(\/[\w.-]+)+$/.test(bare) ? bare.replace(/\.git$/, "") : null;
  return id ? id.toLowerCase() : null;
}

/** The repositories a merge command's arguments name, or null when they make it merge nothing (the help page, auto-merge off). */
function namedBy(args, { short, long }) {
  const repos = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (NOTHING_MERGED.has(arg)) return null;
    const repo = /^(?:--repo=|-R=?)(.+)$/.exec(arg)?.[1];
    if (repo !== undefined) repos.push(repositoryNamed(repo));
    else if (arg === "-R" || arg === "--repo") repos.push(repositoryNamed(args[++i] ?? ""));
    else if (long.includes(arg) || (/^-[A-Za-z]+$/.test(arg) && short.includes(arg.at(-1)))) i++;
    else if (/^https?:\/\//.test(arg)) repos.push(repositoryNamed(arg));
  }
  return repos;
}

const LEADING = new Set(["then", "do", "if", "else", "!"]);

/** Where the command itself starts: past assignments, the shell words that may stand before it, and a `case` arm's pattern. */
function commandStart(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (w === "case") {
      const at = words.indexOf("in", i + 1);
      if (at < 0) break;
      i = at + 1;
    } else if (LEADING.has(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || (w.endsWith(")") && w !== "$()")) i++;
    else if (words[i + 1] === ")") i += 2;
    else break;
  }
  return i;
}

/** `[{ cli: "gh"|"glab", repos: (string|null)[] }]`, one per merge command in the line; `repos` is what it names, if anything. */
export function mergeCommands(line) {
  const found = [];
  for (const command of shellCommands(line)) {
    const words = command.slice(commandStart(command));
    const kind = CLIS.find((c) => c.words.every((w, n) => words[n] === w));
    if (!kind) continue;
    const repos = namedBy(words.slice(3), kind);
    if (repos) found.push({ cli: kind.cli, repos });
  }
  return found;
}
