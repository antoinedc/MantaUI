// @vitest-environment jsdom
//
// Settings → Servers (#486) in the Settings window: where the section sits, that search finds it, and the Box page's own removal now reading
// "Unpair this box" (approved 26 Dec) so it can't be taken for removing a server.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import { Settings } from "./Settings";
import { SETTING_SECTIONS, searchSettings, SETTINGS } from "../shared/settingsSchema";

let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
  delete (window as { __mantaPreload?: unknown }).__mantaPreload;
  document.body.replaceChildren();
});

async function open(section: "box" | "servers") {
  resetStore();
  installMockApi({
    configGet: () => Promise.resolve({}),
    getServerVersion: () => Promise.resolve({ version: "0" }),
    getClientVersion: () => Promise.resolve({ version: "0" }),
    serversList: () => Promise.resolve({ canAdd: true, servers: [], adding: [], box: { name: "my-box", running: 0, places: 4, cpuPct: null, memUsedPct: null, diskFreeGb: null } }),
  });
  h = mount(<Settings onClose={() => {}} initialSection={section} />);
  await h.flush();
}

describe("Settings → Servers in the window", () => {
  it("is a SETUP section right after Box, on the desktop only, and search finds it by 'server'", () => {
    const ids = SETTING_SECTIONS.map((s) => s.id);
    expect(ids[ids.indexOf("box") + 1]).toBe("servers");
    expect(SETTING_SECTIONS.find((s) => s.id === "servers")!.group).toBe("SETUP");
    for (const q of ["server", "sandbox", "Freestyle", "usage", "cost"]) expect(searchSettings(SETTINGS, q, "desktop").map((e) => e.id), q).toContain("serversCard");
    expect(searchSettings(SETTINGS, "server", "mobile").map((e) => e.id)).not.toContain("serversCard");
  });

  it("opens the page", async () => {
    await open("servers");
    expect(h!.text()).toContain("Handed-off tasks that use a Claude model can run on any of these.");
    expect(h!.text()).toContain("This box");
  });

  it("says Unpair this box on the Box page and in its dialog, and still unpairs", async () => {
    const authUnpair = vi.fn(async () => ({ ok: false as const, message: "nope" }));
    (window as { __mantaPreload?: unknown }).__mantaPreload = { authUnpair };
    await open("box");
    const press = async (label: string) => {
      const b = [...document.body.querySelectorAll("button")].find((x) => x.textContent === label)!;
      expect(b, label).toBeTruthy();
      await act(async () => b.click());
      await h!.flush();
    };
    expect(document.body.textContent).toContain("Unpair this box");
    expect(document.body.textContent).not.toContain("Remove server");
    await press("Unpair…");
    expect(document.body.textContent).toContain("Unpair this box?");
    expect(document.body.textContent).toContain("This computer forgets the box and your list of projects.");
    await press("Unpair");
    expect(authUnpair).toHaveBeenCalled();
  });
});
