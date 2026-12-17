import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

describe('BET-8 E2E Smoke Gate', () => {
  it('should confirm Playwright is installed', () => {
    // Run the installed CLI with node directly. This test runs under `npm test`
    // (npm -> vitest), and a nested `npx playwright` inside an npm script
    // inherits npm's run-script environment and aborts with `npm EUSAGE` on
    // Freestyle VMs, which stopped the whole run before the server suite.
    const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
    const version = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf-8' }).trim();
    expect(version).toMatch(/^Version \d+\.\d+\.\d+$/);
    // Spawning the CLI takes more than vitest's 5 s default when the suite runs under full load.
  }, 60_000);

  it('should confirm the e2e test file exists', () => {
    const { existsSync } = require('fs');
    const testFile = 'tests/e2e/example.e2e.ts';
    expect(existsSync(testFile)).toBe(true);
  });

  it('should confirm the check-e2e-smoke.sh script exists', () => {
    const { existsSync } = require('fs');
    const script = 'scripts/check-e2e-smoke.sh';
    expect(existsSync(script)).toBe(true);
  });
});
