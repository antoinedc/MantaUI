import { defineConfig, configDefaults } from "vitest/config";
// @ts-expect-error — plain .mjs helper, no types; see scripts/testSandbox.mjs.
import { sandboxStateHome, sandboxClaudeConfigDir } from "./scripts/testSandbox.mjs";

const sandboxHome: string = sandboxStateHome();

export default defineConfig({
  test: {
    // A shared CI machine can freeze for 15+ s: with the default 5 s one freeze fails a one-second test, and the timed-out
    // test then breaks every later one in its file.
    testTimeout: 60_000,
    // Point every worker's box-state directory at a throwaway dir. Renderer
    // tests don't touch ~/.manta today, but src/shared/** is imported by both
    // sides and nothing stops a future vitest test from pulling in a server
    // module — which, unsandboxed, would read and WRITE the live box's stores
    // (credentials, secrets, schedules). See scripts/testSandbox.mjs for the
    // incident that motivated this.
    // CLAUDE_CONFIG_DIR does the same for the box's live Claude login
    // (`CREDENTIALS_PATH` honours it), so no test can read or copy the real one.
    // Re-point localStorage/sessionStorage at jsdom's (Node 25+ shadows them) — see the file.
    setupFiles: ["./vitest.setup.mjs"],
    env: { MANTA_STATE_HOME: sandboxHome, CLAUDE_CONFIG_DIR: sandboxClaudeConfigDir(sandboxHome) },
    // src/server/**, src/gateway/** and scripts/** use node:test (run via
    // `node --test`), not vitest. .claude/** holds Claude Code worktrees —
    // nested copies of this repo (incl. their own *.test.mjs) that vitest
    // must not collect. video/** has its own lockfile + deps (Remotion) and
    // its own vitest config; the root resolver has no remotion on its
    // node_modules path, so root vitest must NOT collect video tests.
    exclude: [
      ...configDefaults.exclude,
      "src/server/**",
      // node:test files under src/shared (run via `node --test`) — the .ts
      // vitest tests in the same dir stay collected. Only the .mjs ones.
      "src/shared/**/*.test.mjs",
      "src/gateway/**",
      "src/coordinator/**", // node:test
      "src/cli/**", // node:test (the manta entry point)
      "src/worker/**/*.test.mjs", // node:test
      "scripts/**",
      "docs/reviews/evidence/**", // probes a review ran by hand, node:test among them
      "tests/worker-conformance/**", // node:test and its own runner
      ".claude/**",
      "video/**",
    ],
  },
});
