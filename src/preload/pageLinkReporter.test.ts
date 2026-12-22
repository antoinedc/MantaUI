// The part of the frame's preload that runs in a page's frame, in an isolated world the page can't reach (review item 1): a click is reported to the main process only when it is `isTrusted`, only for an
// `<a href>` (or something inside one), with the address as the document resolves it. The real wiring to the frame's window and to a real person's click is checked in the shipped Electron (scripts/visual/wm-pages-electron.cjs).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installPageLinkReporter, type ReporterEnv } from "./pageLinkReporter";

vi.mock("electron", () => ({ ipcRenderer: { send: vi.fn() } }));

type Node = { localName: string; href?: string };
const a = (href?: string): Node => ({ localName: "a", ...(href !== undefined ? { href } : {}) });
const asNode = (n: Node) => ({ localName: n.localName, hasAttribute: (name: string) => name === "href" && n.href !== undefined, getAttribute: (name: string) => (name === "href" ? (n.href ?? null) : null) });

describe("installPageLinkReporter", () => {
  const reported: string[] = [];
  const handlers: Record<string, (e: { isTrusted: boolean; composedPath(): unknown[] }) => void> = {};
  const env: ReporterEnv = { listen: (type, fn) => void (handlers[type] = fn), resolve: (href) => new URL(href, "https://box.example/artifact-pages/x").href, report: (h) => void reported.push(h) };
  const click = (path: Node[], { trusted, type = "click" }: { trusted: boolean; type?: "click" | "auxclick" }) => handlers[type]({ isTrusted: trusted, composedPath: () => path.map(asNode) });

  beforeEach(() => {
    reported.length = 0;
    installPageLinkReporter(env);
  });

  it("listens in both the click and the auxclick (middle click) of the frame", () => {
    expect(Object.keys(handlers).sort()).toEqual(["auxclick", "click"]);
  });

  it("reports a trusted click on a link, or on something inside one, with the address resolved against the document", () => {
    click([{ localName: "span" }, a("/docs?x=1")], { trusted: true });
    click([a("https://example.com/z")], { trusted: true, type: "auxclick" });
    expect(reported).toEqual(["https://box.example/docs?x=1", "https://example.com/z"]);
  });

  it("reports nothing for a script's click or dispatched event (not trusted), a click on a button, an anchor with no href, or an address that can't be resolved", () => {
    click([a("/docs")], { trusted: false });
    click([{ localName: "button" }], { trusted: true });
    click([a()], { trusted: true });
    click([a("https://")], { trusted: true });
    expect(reported).toEqual([]);
  });
});
