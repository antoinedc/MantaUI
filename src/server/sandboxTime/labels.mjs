// What one shell command counts as (spec 2026-12-28-sandbox-time-report.md, §2). The command is parsed and only the programs it runs,
// with their words, are looked at: file text, comments and here-documents never count. Nothing of the command leaves this function.
import { forEachChild, parse } from "unbash";

const W = String.raw;
const RUNNER = "(?:npm|pnpm|yarn|bun|npx|node|deno|nx|turbo|lerna|rush|make|just|task|rake|rails|bundle|mage|go|cargo|dotnet|mvnw?|gradlew?|sbt|mix|swift|xcodebuild|zig|bazel|docker|podman|composer|php|flutter|dart|cmake|python3?|uv|poetry|next|vite|astro|expo)";
const PASSIVE = new Set("[ [[ awk cat cd chmod cp cut date df diff du echo export file find grep head jq kill less ln ls mkdir mv pgrep pkill printf ps pwd rg rm sed sort stat tail tee test touch tr true uniq wc which".split(" "));
const GIT = new Set(["git", "gh", "glab"]);
const RULES = [
  ["tests", new RegExp(W`\b(vitest|jest|mocha|cypress run|playwright test|pytest|tox|nox|unittest|rspec|phpunit|ctest|nextest)\b|\s--test\b|\b${RUNNER}\b.*?[\s:](tests?|e2e)\b|\btest:[\w:-]+|\S[._](test|spec)\.\w+|\S_test\.\w+|\b(npm|pnpm|yarn) t\b|\b(gradlew?|mvnw?)\b.*\b(check|verify)\b`)],
  ["builds", new RegExp(W`\b${RUNNER}\b.*?[\s:](build|bake|assemble\w*|package|archive|compile)\b|\bbuild:[\w:-]+|\btsc\b.*\s(-b|--build)\b|\bcmake --build\b|^(\S*\/)?(make|ninja|webpack|rollup|esbuild|gcc|g\+\+|clang|rustc|javac)\b`)],
  ["checks", /\btype-?check\b|\btsc\b|\blint\w*\b|\b(eslint|biome|prettier|mypy|pyright|ruff|flake8|black|pylint|rubocop|golangci-lint|gofmt|shellcheck|swiftlint|swiftformat|ktlint)\b|\bcargo (check|clippy|fmt)\b|\bgo vet\b|\b(npm|pnpm|yarn|bun) (run )?check\b/],
  ["installs", /\b(npm|pnpm|yarn|bun) (ci|i|install|add)\b|^yarn$|\b(playwright|pip3?|gem|bundle|brew|go|cargo|poetry|pod|composer|rustup) install\b|\b(apt|apt-get|dnf|yum|apk) (-\S+ )*(install|add|update)\b|\buv (sync|pip install|add)\b|\bgo mod download\b|\bcargo fetch\b/],
];
const LOOPS = new Set(["While", "For", "Until", "ArithmeticFor"]);

/** → "tests" | "builds" | "checks" | "installs" | "waiting" | "git" | "commands": the first that matches. */
export function labelOf(command, parseScript = parse) {
  if (typeof command !== "string") return "commands";
  const ran = [];
  let loop = false;
  const visit = (node) => {
    if (LOOPS.has(node.type)) loop = true;
    if (node.type === "Command" && node.name) ran.push([node.name.value ?? node.name.text, ...node.suffix.filter((w) => w.type === "Word").map((w) => w.value ?? w.text)]);
    forEachChild(node, visit);
  };
  try {
    visit(parseScript(command));
  } catch {
    return "commands"; // (no log: the parser's message would quote the command)
  }
  // programs that only read, print or move files are ignored; git programs count only as git
  const text = ran.filter(([name]) => !PASSIVE.has(name) && !GIT.has(name)).map((words) => words.join(" "));
  for (const [kind, rule] of RULES) if (text.some((line) => rule.test(line))) return kind;
  const waits = ([name, first]) =>
    (name === "sleep" && (loop || !(parseFloat(first) < 10))) ||
    (name === "tail" && first?.startsWith("--pid")) ||
    (name === "timeout" && /tail --pid/.test(text.join("\n")));
  if (ran.some(waits)) return "waiting";
  return ran.some(([name]) => GIT.has(name)) ? "git" : "commands";
}
