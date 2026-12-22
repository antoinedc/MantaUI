import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Item #120: a push-triggered workflow reads its YAML and its checkout from the
 * PUSHED branch, so anything it runs is editable by whoever pushes
 * `agent/**`. The admin-owned `BUNDLE_PUSH_TOKEN` must therefore only reach a
 * workflow that GitHub loads from the default branch (`workflow_run`,
 * `workflow_dispatch`), and that workflow must run main's copy of the script.
 */

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ file: f, text: readFileSync(join(dir, f), "utf8") }));

/** Text of the top-level `on:` block (comments stripped). */
function onBlock(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^on:/.test(l));
  assert.notEqual(start, -1, "workflow has no top-level `on:`");
  const out = [lines[start]];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l)) break;
    out.push(l);
  }
  return out.filter((l) => !/^\s*#/.test(l)).join("\n");
}

const withoutComments = (text) =>
  text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

const TOKEN_USERS = workflows.filter((w) => withoutComments(w.text).includes("BUNDLE_PUSH_TOKEN"));

describe("BUNDLE_PUSH_TOKEN reaches only default-branch workflows", () => {
  test("something uses the token (guards against the test going vacuous)", () => {
    assert.ok(TOKEN_USERS.some((w) => w.file === "agent-branch-pr.yml"));
  });

  for (const w of TOKEN_USERS) {
    test(`${w.file} is not triggered by push or pull_request`, () => {
      const on = onBlock(w.text);
      assert.doesNotMatch(on, /^\s*(push|pull_request|pull_request_target|create)\b/m);
      assert.match(on, /workflow_run|workflow_dispatch|schedule/);
    });
  }
});

/**
 * Item #129: a repo-level secret is readable by a workflow file pushed to ANY
 * branch (the branch adds its own `on: push` workflow that prints it). An
 * Environment secret is only handed to a job that names the environment, and
 * the Environment's deployment-branch rule (set to `main` by the owner) refuses
 * every other ref. So each job that uses the token must name its Environment.
 */
describe("BUNDLE_PUSH_TOKEN is read only through an Environment", () => {
  for (const w of TOKEN_USERS) {
    test(`every job in ${w.file} that uses the token declares \`environment:\``, () => {
      const text = withoutComments(w.text);
      const jobsAt = text.search(/^jobs:/m);
      assert.notEqual(jobsAt, -1, "workflow has no `jobs:`");
      const jobs = text.slice(jobsAt).split(/^  (?=[A-Za-z0-9_-]+:\s*$)/m).slice(1);
      const users = jobs.filter((j) => j.includes("BUNDLE_PUSH_TOKEN"));
      assert.ok(users.length > 0, "no job found that uses the token");
      for (const j of users) {
        assert.match(
          j,
          /^    environment: [A-Za-z0-9_-]+\s*$/m,
          `job ${j.split(":")[0]} reads BUNDLE_PUSH_TOKEN without an environment`,
        );
      }
    });
  }
});

describe("agent-branch-pr.yml runs main's copy of the script", () => {
  const w = workflows.find((x) => x.file === "agent-branch-pr.yml");
  const text = withoutComments(w.text);

  test("is triggered by the push signal workflow, not by the push itself", () => {
    const on = onBlock(w.text);
    assert.match(on, /workflow_run:/);
    assert.match(on, /workflow_dispatch:/);
  });

  test("checks out the default branch explicitly", () => {
    assert.match(text, /uses: actions\/checkout@[^\n]*\n\s+with:[\s\S]*?ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  });

  test("never interpolates the branch name into the shell", () => {
    // `${{ ... }}` inside `run:` is expanded before bash parses it, so a branch
    // named with `$(...)` would execute. The branch goes through `env:` only.
    const run = text.slice(text.indexOf("run: |"));
    assert.doesNotMatch(run, /\$\{\{\s*(inputs\.branch|github\.event\.workflow_run|github\.ref_name)/);
  });
});

describe("the push signal workflow holds no secrets", () => {
  const signal = workflows.find((x) => x.file === "agent-branch-pr-signal.yml");

  test("exists and triggers on agent branch pushes", () => {
    assert.ok(signal, "agent-branch-pr-signal.yml is missing");
    const on = onBlock(signal.text);
    assert.match(on, /push:/);
    assert.match(on, /agent\/\*\*/);
    assert.match(on, /multica\/\*\*/);
  });

  test("references no secret and no script, and asks for no permissions", () => {
    const text = withoutComments(signal.text);
    assert.doesNotMatch(text, /secrets\./);
    assert.doesNotMatch(text, /actions\/checkout/);
    assert.match(text, /permissions: \{\}/);
  });

  test("its name is the one agent-branch-pr.yml listens for", () => {
    const name = signal.text.match(/^name: (.+)$/m)[1].trim();
    const main = workflows.find((x) => x.file === "agent-branch-pr.yml");
    assert.ok(onBlock(main.text).includes(`"${name}"`), `workflow_run must list "${name}"`);
  });
});
