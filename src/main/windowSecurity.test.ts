import { describe, it, expect, vi } from "vitest";
import {
  shouldAllowNavigation,
  externalUrlOrNull,
  openExternalChecked,
} from "./windowSecurity";

describe("shouldAllowNavigation", () => {
  it("allows navigating to the app's own URL (reload)", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "file:///app/index.html")).toBe(true);
  });

  it("allows a same-URL reload in dev (http origin)", () => {
    expect(shouldAllowNavigation("http://localhost:5173/", "http://localhost:5173/")).toBe(true);
  });

  it("denies navigation to a foreign https origin", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "https://evil.example")).toBe(false);
  });

  it("denies navigation to a file path", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "file:///etc/passwd")).toBe(false);
  });

  it("denies a different same-origin path", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "file:///app/other.html")).toBe(false);
  });

  it("denies when either side is unparseable (fail closed)", () => {
    expect(shouldAllowNavigation("file:///app/index.html", "not a url")).toBe(false);
    expect(shouldAllowNavigation("not a url", "file:///app/index.html")).toBe(false);
  });
});

describe("externalUrlOrNull", () => {
  it("returns the URL for http", () => {
    const url = externalUrlOrNull("http://example.com/path");
    expect(url).toBeInstanceOf(URL);
    expect(url?.href).toBe("http://example.com/path");
  });

  it("returns the URL for https", () => {
    const url = externalUrlOrNull("https://example.com/path");
    expect(url).toBeInstanceOf(URL);
    expect(url?.href).toBe("https://example.com/path");
  });

  it("returns null for file:", () => {
    expect(externalUrlOrNull("file:///etc/passwd")).toBeNull();
  });

  it("returns null for smb:", () => {
    expect(externalUrlOrNull("smb://server/share")).toBeNull();
  });

  it("returns null for javascript:", () => {
    expect(externalUrlOrNull("javascript:alert(1)")).toBeNull();
  });

  it("returns null for a custom scheme", () => {
    expect(externalUrlOrNull("manta://pair?box=abc&code=123456")).toBeNull();
  });

  it("returns null for unparseable garbage", () => {
    expect(externalUrlOrNull("not a url at all")).toBeNull();
  });

  it("returns null for a non-string", () => {
    expect(externalUrlOrNull(undefined as unknown as string)).toBeNull();
  });
});

// The desktop openExternal IPC handler: the renderer is not trusted to have
// validated, so the main process applies the same parsed policy before the OS
// is asked to open anything.
describe("openExternalChecked", () => {
  it("opens a valid web address, normalised, with its signed query intact", async () => {
    const open = vi.fn(async (_href: string) => {});
    const uri = "https://claude.ai/oauth/authorize?code=true&state=z-abc123";
    await openExternalChecked(uri, open);
    expect(open).toHaveBeenCalledExactlyOnceWith(uri);
  });

  it("opens a mailto: link (chat links use it)", async () => {
    const open = vi.fn(async (_href: string) => {});
    await openExternalChecked("mailto:a@b.co", open);
    expect(open).toHaveBeenCalledExactlyOnceWith("mailto:a@b.co");
  });

  it("refuses an invalid address and anything that is not web or mail, without opening", async () => {
    for (const raw of ["https://", "file:///etc/passwd", "javascript:alert(1)", "smb://h/s", "manta://pair?x=1", "", "not a url"]) {
      const open = vi.fn(async (_href: string) => {});
      await expect(openExternalChecked(raw, open)).rejects.toThrow(/refus/i);
      expect(open).not.toHaveBeenCalled();
    }
  });

  it("refuses a non-string argument", async () => {
    const open = vi.fn(async (_href: string) => {});
    await expect(openExternalChecked({ url: "https://a.example" } as unknown as string, open)).rejects.toThrow(/refus/i);
    expect(open).not.toHaveBeenCalled();
  });

  it("passes the opener's own failure on", async () => {
    await expect(openExternalChecked("https://example.com", async () => { throw new Error("no handler"); })).rejects.toThrow("no handler");
  });
});
