import { describe, it, expect } from 'vitest';

describe('BET-8 E2E Smoke Gate', () => {
  it('should confirm Playwright is installed', () => {
    const { execFileSync } = require('child_process');
    // Run the installed CLI with the current node, not through `npx`: an enclosing
    // `npx -p node@24 -c "npm test"` leaves npm_config_call / npm_config_package in
    // the environment, and a nested `npx playwright` then fails with npm EUSAGE.
    const cli = require.resolve('@playwright/test/cli');
    const version = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf-8' }).trim();
    expect(version).toMatch(/^Version \d+\.\d+\.\d+$/);
    // Spawning a node process takes more than vitest's 5 s default when the suite runs under full load.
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
