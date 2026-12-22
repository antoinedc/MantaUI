// Which shell lines hold a forge merge command (owner review 2026-12-22, finding 5): the command itself is found however it is
// chained; text that only mentions it (quoted, a search, a commit message, a note) and the forms that merge nothing are not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeCommandCli } from "./autonomy.mjs";

test("a merge command is found in a line, a chain, a substitution and after comments, heredocs and quotes", () => {
  for (const command of [
    "gh pr merge 7",
    "cd /x && gh pr merge 7; ./deploy.sh",
    "gh pr merge '7' --squash --body \"don't; merge | twice\"",
    "gh pr \\\n  merge 7",
    "ls\ngh pr merge 7 2>&1 | tail -1",
    "(cd x; gh pr merge 7)",
    "sleep 1 & gh pr merge 7",
    "# don't forget\ngh pr merge 7",
    "cat > n.md <<'EOF'\nit's a note\nEOF\ngh pr merge 7",
    "cat <<-X | cat\n\tbody\n\tX\ngh pr merge 7",
    "cat <<< hi; gh pr merge 7",
    'echo "$(gh pr merge 7)"',
    "echo $((1<<2)); gh pr merge 7",
    'git commit -m "$(cat <<\'EOF\'\nSay "hi.\nEOF\n)" && gh pr merge 7',
  ]) assert.equal(mergeCommandCli(command), "gh", command);
  assert.equal(mergeCommandCli("GH_TOKEN=x glab mr merge 7"), "glab");
});

test("text that only mentions it, the help page and turning auto-merge off are not a merge", () => {
  for (const command of [
    'rg "glab mr merge|gh pr merge" src',
    'grep -rnE "glab mr merge|gh pr merge" .',
    "git commit --allow-empty -m 'Docs\n\ngh pr merge is now refused' && echo OK",
    'git commit -m "Docs\n\ngh pr merge is now refused"',
    'git commit -m "$(cat <<\'EOF\'\nDocs: say "gh pr merge" no more\n\ngh pr merge is now refused (see the "note\nEOF\n)"',
    "cat > a.md <<'EOF'\ngh pr merge 7\nEOF\necho OK",
    "cat <<\"EOF\" >> a.md\ngh pr merge 7\nEOF",
    "ls # ; gh pr merge 7",
    "echo 'a && gh pr merge 7'",
    "gh pr merge --help",
    "gh pr merge 7 --disable-auto",
    "gh pr view 7",
  ]) assert.equal(mergeCommandCli(command), null, command);
});

test("a merge command inside a case arm and after then, do, if, else and ! is found", () => {
  for (const command of [
    "case $x in a) gh pr merge 7 ;; esac",
    "case $x in a|b) gh pr merge 7;; esac",
    "case $x in *) echo no;; merge ) gh pr merge 7;; esac",
    "case $x in\n  a) echo;;\n  b) gh pr merge 7;;\nesac",
    "if green; then gh pr merge 7; fi",
    "for n in 1 2; do gh pr merge $n; done",
    "if gh pr merge 7; then echo ok; fi",
    "if x; then y; else gh pr merge 7; fi",
    "! gh pr merge 7",
    "if ! GH_TOKEN=x gh pr merge 7; then echo failed; fi",
  ]) assert.equal(mergeCommandCli(command), "gh", command);
  for (const command of ["echo then gh pr merge", "grep 'a) gh pr merge' f", "case $x in a) echo gh pr merge ;; esac", "echo a) gh pr merge"]) assert.equal(mergeCommandCli(command), null, command);
});
