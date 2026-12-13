import { describe, it, expect } from "vitest";
import { externalUrlOrNull, openableUrlOrNull } from "./externalUrl.mjs";

describe("externalUrlOrNull", () => {
  it("accepts http and https and keeps a long signed query untouched", () => {
    const q = `?code=true&state=${"s".repeat(2000)}&redirect_uri=https%3A%2F%2Fa.example%2Fcb`;
    expect(externalUrlOrNull(`https://claude.ai/oauth/authorize${q}`)?.href).toBe(
      `https://claude.ai/oauth/authorize${q}`,
    );
    expect(externalUrlOrNull("http://example.org/x")?.href).toBe("http://example.org/x");
  });

  it("refuses an address that has the right prefix but does not parse", () => {
    expect(externalUrlOrNull("https://")).toBeNull();
    expect(externalUrlOrNull("http://")).toBeNull();
    expect(externalUrlOrNull("https:// spaced")).toBeNull();
  });

  it("refuses other schemes and non-strings", () => {
    for (const raw of ["file:///etc/passwd", "javascript:alert(1)", "smb://h/s", "mailto:a@b.co", "", "x"]) {
      expect(externalUrlOrNull(raw)).toBeNull();
    }
    expect(externalUrlOrNull(undefined as unknown as string)).toBeNull();
  });
});

describe("openableUrlOrNull (what the desktop opens on the OS's behalf)", () => {
  it("is the web policy plus a mailto: link that has an address", () => {
    expect(openableUrlOrNull("https://example.com/a")?.href).toBe("https://example.com/a");
    expect(openableUrlOrNull("mailto:a@b.co")?.href).toBe("mailto:a@b.co");
  });

  it("refuses an empty mailto, an invalid web address and everything else", () => {
    for (const raw of ["mailto:", "https://", "file:///etc/passwd", "javascript:alert(1)", "smb://h/s", "manta://pair?x=1", ""]) {
      expect(openableUrlOrNull(raw)).toBeNull();
    }
  });
});
