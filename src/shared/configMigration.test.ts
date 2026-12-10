import { describe, it, expect } from "vitest";
import { migrateCacheTtlChoice, migrateCacheTtlDefault, migrateHandoffModeDefault, migrateLegacyCapConfig } from "./configMigration.mjs";

describe("migrateLegacyCapConfig", () => {
  it("empty input → {}", () => {
    expect(migrateLegacyCapConfig({})).toEqual({});
    expect(migrateLegacyCapConfig(null)).toEqual({});
    expect(migrateLegacyCapConfig(undefined)).toEqual({});
  });

  it("only capExecutorEnabled=true → pluginsEnabled=true", () => {
    const r = migrateLegacyCapConfig({ capExecutorEnabled: true });
    expect(r.pluginsEnabled).toBe(true);
    expect("capExecutorEnabled" in r).toBe(false);
  });

  it("only capExecutorEnabled=false → pluginsEnabled stays absent", () => {
    // Off default — same as the spec (capExecutorEnabled was OFF by
    // default, pluginsEnabled is OFF by default; absence == OFF).
    const r = migrateLegacyCapConfig({ capExecutorEnabled: false });
    expect(r.pluginsEnabled).toBeUndefined();
    expect("capExecutorEnabled" in r).toBe(false);
  });

  it("all three legacy keys → pluginsEnabled set, the others dropped", () => {
    const r = migrateLegacyCapConfig({
      capExecutorEnabled: true,
      iosBuildRepoPath: "~/projects/better-ui",
      iosSimulatorName: "iPhone 15",
    });
    expect(r.pluginsEnabled).toBe(true);
    expect("capExecutorEnabled" in r).toBe(false);
    expect("iosBuildRepoPath" in r).toBe(false);
    expect("iosSimulatorName" in r).toBe(false);
  });

  it("new pluginsEnabled already set → legacy keys ignored", () => {
    const r = migrateLegacyCapConfig({
      pluginsEnabled: false,
      capExecutorEnabled: true,
    });
    expect(r.pluginsEnabled).toBe(false);
    expect("capExecutorEnabled" in r).toBe(false);
  });

  it("legacy value present AND pluginsEnabled set → new wins", () => {
    const r = migrateLegacyCapConfig({
      capExecutorEnabled: true,
      pluginsEnabled: false,
    });
    expect(r.pluginsEnabled).toBe(false);
    expect("capExecutorEnabled" in r).toBe(false);
  });

  it("preserves unrelated config fields", () => {
    const r = migrateLegacyCapConfig({
      capExecutorEnabled: true,
      autoRenameSessions: true,
      shareAnalytics: false,
    });
    expect(r.pluginsEnabled).toBe(true);
    expect(r.autoRenameSessions).toBe(true);
    expect(r.shareAnalytics).toBe(false);
    expect("capExecutorEnabled" in r).toBe(false);
  });

  it("does not mutate the input", () => {
    const input = { capExecutorEnabled: true };
    const snapshot = JSON.stringify(input);
    migrateLegacyCapConfig(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});

describe("migrateCacheTtlDefault", () => {
  // "1h" was the shipped default and is provably wrong on a stock box:
  // opencode sends its cache breakpoints with no ttl, so Anthropic applies
  // its 5-minute default (measured: usage.cache_creation lands entirely in
  // ephemeral_5m_input_tokens). A persisted "1h" therefore has to be
  // corrected, or every existing box keeps under-warning.
  it("rewrites a persisted 1h to 5m and marks the correction", () => {
    const r = migrateCacheTtlDefault({ cacheTtl: "1h" });
    expect(r.cacheTtl).toBe("5m");
    expect(r.cacheTtlDefaultMigrated).toBe(true);
  });

  it("is one-time — a deliberate 1h re-pick survives", () => {
    const r = migrateCacheTtlDefault({ cacheTtl: "1h", cacheTtlDefaultMigrated: true });
    expect(r.cacheTtl).toBe("1h");
  });

  it("is idempotent (running it on its own output is a no-op)", () => {
    const once = migrateCacheTtlDefault({ cacheTtl: "1h" });
    expect(migrateCacheTtlDefault(once)).toEqual(once);
  });

  it("leaves an explicit 5m alone", () => {
    expect(migrateCacheTtlDefault({ cacheTtl: "5m" }).cacheTtl).toBe("5m");
  });

  it("leaves an absent cacheTtl absent (the schema default applies)", () => {
    const r = migrateCacheTtlDefault({ chatAutoAllow: true });
    expect("cacheTtl" in r).toBe(false);
    expect(r.chatAutoAllow).toBe(true);
  });

  it("null/non-object input → {}", () => {
    expect(migrateCacheTtlDefault(null)).toEqual({});
    expect(migrateCacheTtlDefault(undefined)).toEqual({});
    expect(migrateCacheTtlDefault("nope" as never)).toEqual({});
  });

  it("preserves unrelated config fields", () => {
    const r = migrateCacheTtlDefault({ cacheTtl: "1h", groqApiKey: "k", projects: [] });
    expect(r.groqApiKey).toBe("k");
    expect(r.projects).toEqual([]);
  });

  it("does not mutate the input", () => {
    const input = { cacheTtl: "1h" };
    const snapshot = JSON.stringify(input);
    migrateCacheTtlDefault(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});

describe("migrateCacheTtlChoice", () => {
  // The box used to write `cacheTtl: "5m"` on its own (config:get copied opencode's unset-reads-as-5m into the mirror), so a
  // stored "5m" is not evidence of a choice. Only "never chosen" (absent) gets the per-kind policy.
  it("drops a stored 5m (never a provable choice) and marks the migration", () => {
    const r = migrateCacheTtlChoice({ cacheTtl: "5m", groqApiKey: "k" });
    expect("cacheTtl" in r).toBe(false);
    expect(r.cacheTtlChoiceMigrated).toBe(true);
    expect(r.groqApiKey).toBe("k");
  });

  it("keeps a stored 1h: it is only ever written by a pick", () => {
    expect(migrateCacheTtlChoice({ cacheTtl: "1h" }).cacheTtl).toBe("1h");
  });

  it("is one-time: a 5m picked after the migration survives", () => {
    const r = migrateCacheTtlChoice({ cacheTtl: "5m", cacheTtlChoiceMigrated: true });
    expect(r.cacheTtl).toBe("5m");
  });

  it("leaves an absent cacheTtl absent, and is idempotent", () => {
    const once = migrateCacheTtlChoice({ chatAutoAllow: true });
    expect("cacheTtl" in once).toBe(false);
    expect(migrateCacheTtlChoice(once)).toEqual(once);
  });

  it("null/non-object input → {} and the input is not mutated", () => {
    expect(migrateCacheTtlChoice(null)).toEqual({});
    expect(migrateCacheTtlChoice("nope" as never)).toEqual({});
    const input = { cacheTtl: "5m" };
    migrateCacheTtlChoice(input);
    expect(input).toEqual({ cacheTtl: "5m" });
  });
});

describe("migrateHandoffModeDefault", () => {
  it("rewrites an unmarked stored auto to suggest and marks it", () => {
    const r = migrateHandoffModeDefault({ handoffMode: "auto" });
    expect(r.handoffMode).toBe("suggest");
    expect(r.handoffModeDefaultMigrated).toBe(true);
  });

  it("sets suggest + marker when the key is absent or another value was stored", () => {
    expect(migrateHandoffModeDefault({}).handoffMode).toBe("suggest");
    expect(migrateHandoffModeDefault({ handoffMode: "off" }).handoffMode).toBe("suggest");
  });

  it("is one-time — a marked config is untouched, so a later deliberate auto sticks", () => {
    const marked = { handoffMode: "auto", handoffModeDefaultMigrated: true };
    expect(migrateHandoffModeDefault(marked)).toEqual(marked);
  });

  it("is idempotent", () => {
    const once = migrateHandoffModeDefault({ handoffMode: "auto" });
    expect(migrateHandoffModeDefault(once)).toEqual(once);
  });

  it("null/non-object input → {}, other fields preserved, input not mutated", () => {
    expect(migrateHandoffModeDefault(null)).toEqual({});
    expect(migrateHandoffModeDefault("nope" as never)).toEqual({});
    const input = { handoffMode: "auto", groqApiKey: "k" };
    const snapshot = JSON.stringify(input);
    expect(migrateHandoffModeDefault(input).groqApiKey).toBe("k");
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});
