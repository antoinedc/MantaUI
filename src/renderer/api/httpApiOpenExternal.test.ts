// httpApi.openExternal: the desktop goes through the Electron preload (whose
// main-process handler validates); web/mobile has no preload and the browser
// opens the link itself.

import { describe, it, expect, vi, afterEach } from "vitest";
import { httpApi } from "./httpApi.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubWindow(preload: unknown, open: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("window", { __mantaPreload: preload, open });
}

describe("httpApi.openExternal", () => {
  it("web/mobile (no preload): falls back to window.open with the url", async () => {
    const open = vi.fn();
    stubWindow(null, open);
    await httpApi.openExternal("https://claude.ai/oauth/authorize?state=z-abc123");
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "https://claude.ai/oauth/authorize?state=z-abc123",
      "_blank",
      "noreferrer",
    );
  });

  it("desktop: hands the url to the preload and does not open a window itself", async () => {
    const open = vi.fn();
    const openExternal = vi.fn(async (_u: string) => {});
    stubWindow({ openExternal }, open);
    await httpApi.openExternal("https://example.com/a");
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/a");
    expect(open).not.toHaveBeenCalled();
  });
});
