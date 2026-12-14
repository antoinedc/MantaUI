// fixture/build.mjs — the deterministic part of the fixture: the static state directory.
//
// What it writes under the sandbox HOME (nothing outside it):
//   .manta/auth.json              a fixed box_id / box_token, so recordings carry the same identity every time
//   .manta/ingress.json           a fixed public address (hosted pages / webhook URLs need one)
//   .gitconfig                    a fixed git identity
//   projects/alpha, projects/beta two git repos, fixed history (fixed author/committer dates → fixed shas)
//   <root>/bin/{claude,codex,kimi} stand-ins for the AI CLIs: print their argv, then echo stdin (so launcher
//                                  modes of /pty are testable without a model or a login)
//   uploads/hello.txt etc.        files for the peek / download / upload cases
//
// What it does NOT write: anything the server owns the format of (chats, routines, schedules, jobs, tracker,
// webhooks, secrets, pages, widgets). Those are seeded through the server's own API by fixture/seed.mjs, so the
// same seed works against ANY server that speaks the contract (today's, and later the coordinator).
//
// Deterministic: no clocks, no randomness; running it twice yields byte-identical files and git shas.

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BOX_ID = "0123456789abcdef0123456789abcdef";
export const BOX_TOKEN = "fedcba9876543210fedcba9876543210";
const FIXED_DATE = "2026-01-01T12:00:00+0000";

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: join(cwd, ".."),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: FIXED_DATE,
      GIT_COMMITTER_DATE: FIXED_DATE,
      ...extraEnv,
    },
  });
}

function makeRepo(dir, files, commitMessages) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  commitMessages.forEach((msg, i) => {
    for (const [name, body] of Object.entries(files[i] ?? {})) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", msg, "--no-gpg-sign"]);
  });
}

const STUB_CLI = (name) => `#!/bin/sh
# fixture stand-in for the ${name} CLI: prints how it was launched, then echoes what it is sent.
echo "STUB-${name} argv: $*"
echo "STUB-${name} cwd: $(pwd)"
exec cat
`;

/** @returns {{boxId:string, boxToken:string, projects:{alpha:string,beta:string}, uploadsDir:string}} */
export async function buildFixtureState({ root, home }) {
  mkdirSync(join(home, ".manta"), { recursive: true });
  writeFileSync(
    join(home, ".manta", "auth.json"),
    JSON.stringify({ box_id: BOX_ID, box_token: BOX_TOKEN, created_at: 1767268800000 }, null, 2),
    { mode: 0o600 },
  );
  // the box's public address (hosted pages and webhook URLs need one); a fixed, unroutable name — nothing ever connects to it
  writeFileSync(join(home, ".manta", "ingress.json"), JSON.stringify({ mode: "tailscale", serverUrl: "https://box.fixture.invalid" }, null, 2));
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n");

  const alpha = join(home, "projects", "alpha");
  const beta = join(home, "projects", "beta");
  makeRepo(
    alpha,
    [
      { "README.md": "# alpha\n\nThe first fixture project.\n", "src/index.js": "export const alpha = 1;\n" },
      { "src/util.js": "export const util = () => 'alpha';\n", "notes/todo.md": "- [ ] ship alpha\n" },
    ],
    ["alpha: initial commit", "alpha: add util and notes"],
  );
  makeRepo(
    beta,
    [{ "README.md": "# beta\n\nThe second fixture project.\n", "docs/guide.md": "# Guide\n\nhello beta\n" }],
    ["beta: initial commit"],
  );

  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "codex", "kimi"]) {
    writeFileSync(join(bin, name), STUB_CLI(name));
    chmodSync(join(bin, name), 0o755);
  }

  const uploadsDir = join(home, "fixture-files");
  mkdirSync(uploadsDir, { recursive: true });
  writeFileSync(join(uploadsDir, "hello.txt"), "hello from the fixture\n");
  writeFileSync(join(uploadsDir, "notes.md"), "# Notes\n\nA markdown file for peek.\n");
  // a 1x1 PNG, for the image peek / media cases
  writeFileSync(
    join(uploadsDir, "dot.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  );

  return { boxId: BOX_ID, boxToken: BOX_TOKEN, projects: { alpha, beta }, uploadsDir };
}
