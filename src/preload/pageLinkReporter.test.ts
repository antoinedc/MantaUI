// @vitest-environment jsdom
//
// What runs in a page's frame, in the preload's isolated world (review item 1): a click is reported to the main process only when it is `isTrusted`, only for an `<a href>`, with the address as the browser resolves it.
import { beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ ipcRenderer: { send } }));

import { installPageLinkReporter } from "./pageLinkReporter";
import { IPC } from "../shared/types";

/** jsdom builds every event untrusted; a person's click is the one the browser itself makes: stand in for that by overriding `isTrusted` on the instance */
const click = (target: Element, { trusted, type = "click" }: { trusted: boolean; type?: string }) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true });
  Object.defineProperty(e, "isTrusted", { value: trusted });
  target.dispatchEvent(e);
};

describe("installPageLinkReporter", () => {
  beforeEach(() => {
    send.mockClear();
    document.body.innerHTML = `<a id="a" href="/docs?x=1"><span id="inner">go</span></a><a id="nohref">no</a><button id="b">b</button><a id="abs" href="https://example.com/z">z</a>`;
  });
  installPageLinkReporter();

  it("reports a trusted click on a link, and on something inside it, with the address resolved against the document", () => {
    click(document.getElementById("a")!, { trusted: true });
    click(document.getElementById("inner")!, { trusted: true });
    click(document.getElementById("abs")!, { trusted: true, type: "auxclick" });
    const docs = new URL("/docs?x=1", document.baseURI).href;
    expect(send.mock.calls).toEqual([[IPC.pageLinkClicked, docs], [IPC.pageLinkClicked, docs], [IPC.pageLinkClicked, "https://example.com/z"]]);
  });

  it("reports nothing for a script's click or dispatched event, a click on a button, or an anchor with no href", () => {
    click(document.getElementById("a")!, { trusted: false });
    document.getElementById("abs")!.click();
    click(document.getElementById("b")!, { trusted: true });
    click(document.getElementById("nohref")!, { trusted: true });
    expect(send).not.toHaveBeenCalled();
  });
});
