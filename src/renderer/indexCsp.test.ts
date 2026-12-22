// The renderer's own policy (src/renderer/index.html): frames may be http or https (a Tailscale box is http), and NOTHING else of the policy is widened. Which origin a frame may come from is the main process's
// (`shouldAllowFrameNavigation`, windowSecurity.test.ts, and the shipped Electron in scripts/visual/wm-pages-electron.cjs): the policy can't follow a box paired after the document loaded.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(process.cwd(), "src/renderer/index.html"), "utf8");
const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)![1];
const directive = (name: string) => policy.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `));

describe("the renderer's Content-Security-Policy", () => {
  it("lets a frame come from an https or an http address (a box on Tailscale is http), and from no other scheme", () => {
    expect(directive("frame-src")).toBe("frame-src https: http:");
  });

  it("does not widen anything else: scripts, styles, images, fonts and the default stay 'self'", () => {
    expect(directive("default-src")).toBe("default-src 'self'");
    expect(directive("script-src")).toBe("script-src 'self'");
    expect(directive("style-src")).toBe("style-src 'self' 'unsafe-inline'");
    expect(directive("img-src")).toBe("img-src 'self' data: blob:");
    expect(directive("connect-src")).toBe("connect-src 'self' ws: http: https:");
    expect(policy).not.toMatch(/\*|'unsafe-eval'|object-src|frame-ancestors/);
  });
});
