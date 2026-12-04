import { expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { allowRequestFrameNavigation, installRequestViewerGuard, isRequestTicket } from "./requestViewerPolicy";
const ticket = "https://box.example/api/requests/view/" + "a".repeat(43);
it("only permits the trusted host to mount a secure same-box private ticket", () => {
  expect(isRequestTicket(ticket, "https://box.example")).toBe(true);
  for (const url of [ticket.replace("https:", "http:"), ticket.replace("box.example", "foreign.example"), ticket + "?token=x", "blob:" + ticket, ticket + "#x"]) expect(isRequestTicket(url, "https://box.example")).toBe(false);
  expect(allowRequestFrameNavigation({ url: ticket, current: "about:blank", initiator: "file:///app/index.html", frameName: "manta-request-viewer", boxUrl: "https://box.example" })).toBe(true);
});
it("denies self-navigation, parent navigation and a different ticket initiated by untrusted HTML", () => {
  for (const url of ["https://remote.example/?data=private", "file:///app/index.html", ticket.replace(/a+$/, "b".repeat(43)), ticket]) {
    expect(allowRequestFrameNavigation({ url, current: ticket, initiator: ticket, frameName: "manta-request-viewer", boxUrl: "https://box.example" })).toBe(false);
  }
});
it("relays Escape only while the trusted main frame owns a viewer and prevents a second parent dismissal", () => {
  const contents = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn() });
  installRequestViewerGuard(contents as unknown as WebContents, () => "https://box.example");
  const event = { preventDefault: vi.fn() }, key = { type: "keyDown", key: "Escape" };
  contents.emit("ipc-message", { senderFrame: {} }, "requests:viewer-active", true);
  contents.emit("before-input-event", event, key); expect(contents.send).not.toHaveBeenCalled();
  contents.emit("ipc-message", { senderFrame: contents.mainFrame }, "requests:viewer-active", true);
  contents.emit("before-input-event", event, key);
  expect(event.preventDefault).toHaveBeenCalledOnce(); expect(contents.send).toHaveBeenCalledWith("requests:viewer-escape");
  contents.emit("ipc-message", { senderFrame: contents.mainFrame }, "requests:viewer-active", false);
  contents.emit("before-input-event", event, key); expect(contents.send).toHaveBeenCalledTimes(1);
});
