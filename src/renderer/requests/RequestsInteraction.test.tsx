// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockApi, mount, type Harness } from "../testHarness";
import type { OpencodeMessage } from "../../shared/types";
import { RequestCard } from "./RequestDetails";
import { OPEN_TRACKING, RequestAnnotation, RequestsChatBoundary } from "./RequestsChat";
import { cap, csv, mockup, report } from "./fixtures.test-support";
let h: Harness | null = null;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;
async function click(label: string) { expect(button(label)).toBeTruthy(); await act(async () => { button(label).click(); }); await h!.flush(); }
beforeEach(() => {
  localStorage.setItem("manta_server", "https://box.example"); localStorage.setItem("manta_token", crypto.randomUUID());
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  installMockApi({ agentsProjects: async () => [{ slug: "fixture", name: "Fixture table" }] });
});
afterEach(() => { h?.unmount(); h = null; window.__mantaPreload = null; vi.restoreAllMocks(); });
it("keeps finding and an exact receipt-scoped save together, with destination and visible Reveal failure", async () => {
  const download = vi.fn(async () => "/Users/test/Downloads/rows (1).csv");
  window.__mantaPreload = { downloadRequestFile: download } as never;
  installMockApi({ revealInFolder: async () => { throw new Error("OS refused"); } });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ v: 1, ok: true, artifact: csv.currentAnswer!.artifacts[0], contentPath: "/api/requests/req_csv/artifacts/rcp_csv/content?projectSlug=fixture&requestRevision=1", checkedAt: 123, viewer: null })));
  h = mount(<div className="request-list"><RequestCard row={csv} /></div>);
  await click("Download rows.csv");
  expect(download).toHaveBeenCalledWith(expect.objectContaining({ requestId: "req_csv", receiptId: "rcp_csv", requestRevision: 1, historical: false }));
  expect(h.text()).toContain("Alpha has the most rows");
  expect(h.text()).toContain("Saved rows (1).csv to /Users/test/Downloads");
  await click("Reveal"); expect(h.text()).toContain("Couldn't reveal the saved file");
});
it("shows no default older mockup while a revision is pending and retains unavailable findings", () => {
  h = mount(<div className="request-list"><RequestCard row={{ ...mockup, requestRevision: 2 }} /></div>);
  expect(button("Open mockup")).toBeUndefined();
  expect(h.text()).toContain("Your revised answer is pending");
  h.rerender(<div className="request-list"><RequestCard row={{ ...mockup, currentAnswer: { ...mockup.currentAnswer!, artifacts: [{ ...mockup.currentAnswer!.artifacts[0], availability: "expired" }] } }} /></div>);
  expect(h.text()).toContain("Try the private table");
  expect(h.text()).toContain("This version expired. The answer is still here");
  expect(button("Open mockup")).toBeUndefined();
});
it("chat annotates only the exact delivered source and enrollment retries reuse their mutation id", async () => {
  const mutations: string[] = []; let fail = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).includes("capabilities")) return new Response(JSON.stringify({ result: cap }));
    if (String(url).includes("requests%3Aenroll")) {
      mutations.push(JSON.parse(String(init?.body)).args[0].mutationId);
      if (fail) { fail = false; return new Response(JSON.stringify({ v: 1, ok: false, code: "unavailable" }), { status: 503 }); }
      return new Response(JSON.stringify({ result: { v: 1, ok: true, enrollment: { id: "enr1", sessionIds: ["ses_chat"], projectSlug: "fixture", enabled: true, sinceMessageId: null, sinceAt: 1 } } }));
    }
    return new Response(JSON.stringify({ result: report([mockup]) }));
  });
  const message = (id: string) => ({ info: { id, role: "user" }, parts: [] } as unknown as OpencodeMessage);
  h = mount(<RequestsChatBoundary sessionId="ses_chat" active eligible><p>Unrelated original text</p><RequestAnnotation sessionId="ses_chat" message={message("msg_other")} /><RequestAnnotation sessionId="ses_chat" message={message("msg_ask")} /></RequestsChatBoundary>);
  await h.flush(); await h.flush();
  expect(h.container.querySelectorAll("article")).toHaveLength(1);
  expect(h.text()).toContain("Unrelated original text");
  await act(async () => { window.dispatchEvent(new CustomEvent(OPEN_TRACKING, { detail: { sessionId: "ses_chat" } })); });
  await h.flush();
  // An existing request locks the enrollment to its recorded project. The action is off, never a project retarget.
  await click("Stop tracking"); await click("Stop tracking");
  expect(mutations).toHaveLength(2); expect(mutations[0]).toBe(mutations[1]);
});
