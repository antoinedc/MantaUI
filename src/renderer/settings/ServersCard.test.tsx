// @vitest-environment jsdom
//
// Settings → Servers (#486): the acceptance of docs/screens/servers/contract.md as changed by the PR 3 brief, on fixtures.
// The box is a fake `serversList` / `serversAddCommand` / `serversRemove` and a fake `servers.changed`.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ServerBox, ServerRow, ServersList } from "../../shared/servers";
import { mount, installMockApi, type Harness } from "../testHarness";
import { ServersCard } from "./ServersCard";
import { serverTime } from "./serversView";

const row = (name: string, over: Partial<ServerRow> = {}): ServerRow => ({
  id: name, name, addedAt: new Date(2026, 11, 24, 14, 2).getTime(), addId: null, state: "ready", running: 0, places: 10, cpuPct: 12, memUsedPct: 31, diskFreeGb: 182, unsaved: [], ...over,
});
const theBox: ServerBox = { name: "my-box", running: 1, places: 4, cpuPct: 20, memUsedPct: 40, diskFreeGb: 90 };
const listOf = (servers: ServerRow[] = [], over: Partial<ServersList> = {}): ServersList => ({ canAdd: true, servers, adding: [], box: theBox, ...over });

let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
  vi.useRealTimers();
  delete (window as { __mantaPreload?: unknown }).__mantaPreload;
  document.body.replaceChildren();
});

async function open(first: ServersList = listOf(), api: Record<string, unknown> = {}) {
  const box = { list: first, commands: 0 };
  let publish = () => {};
  const clipboard = vi.fn(async (_text: string) => {});
  (window as { __mantaPreload?: unknown }).__mantaPreload = { clipboardWriteText: clipboard };
  const { api: mock } = installMockApi({
    serversList: () => Promise.resolve(box.list),
    serversAddCommand: () => {
      const n = ++box.commands;
      return Promise.resolve({ command: `curl join-${n}`, addId: `add-${n}`, expiresAt: Date.now() + 15 * 60_000, tailnetOnly: false });
    },
    serversRemove: () => Promise.resolve({ ok: true }),
    onServersChanged: (cb: () => void) => {
      publish = cb;
      return () => {};
    },
    ...api,
  });
  h = mount(<ServersCard />);
  await h.flush();
  return {
    api: mock,
    box,
    clipboard,
    /** The box's list changes and says so. */
    async changed(next: ServersList) {
      box.list = next;
      await act(async () => publish());
      await h!.flush();
    },
  };
}

const all = <T extends HTMLElement = HTMLElement>(sel: string) => [...document.body.querySelectorAll<T>(sel)];
const text = () => document.body.textContent ?? "";
const said = () => h!.container.querySelector('p[role="status"]')!.textContent;
const rows = () => all("li[data-server-id]");
const rowOf = (id: string) => rows().find((r) => r.dataset.serverId === id)!;
const boxRow = () => document.body.querySelector<HTMLElement>("li[data-box-row]")!;
const panel = () => document.body.querySelector<HTMLElement>(".manta-servers-panel");
const dialog = () => all('[role="dialog"]').at(-1) ?? null;
const button = (label: string, root: ParentNode = document.body) =>
  [...root.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === label) ?? null;
async function press(label: string, root: ParentNode = document.body) {
  const b = button(label, root);
  expect(b, `the "${label}" button`).toBeTruthy();
  await act(async () => {
    b!.focus();
    b!.click();
  });
  await h!.flush();
}
const escape = async (target: Element = document.activeElement ?? document.body) => {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
};
const joining = (addId: string, name: string, again = false) => ({ addId, name, again });

describe("the list", () => {
  it("shows each state with its pill, line and Remove button or none", async () => {
    const at = new Date(2026, 11, 24, 14, 2).getTime();
    await open(listOf([
      row("ready"), row("updating", { state: "updating", running: 2 }), row("reconnecting", { state: "reconnecting" }),
      row("removing", { state: "removing" }), row("silent-removing", { state: "removing", since: at }),
      row("gone", { state: "unreachable", since: at, running: 2, until: at + 600_000 }), row("unsafe", { state: "unused", reason: "not_isolated" }),
    ]));
    const seen = rows().map((r) => ({
      id: r.dataset.serverId,
      pill: r.querySelector(".wm-pill")!.textContent,
      tone: r.querySelector(".wm-pill")!.getAttribute("data-tone"),
      why: r.querySelector("p")?.textContent ?? "",
      remove: !!r.querySelector(".manta-servers-remove"),
    }));
    expect(seen.map((s) => [s.id, s.tone, s.remove])).toEqual([
      ["ready", "ok", true], ["updating", "run", true], ["reconnecting", "run", false], ["removing", "run", false],
      ["silent-removing", "danger", true], ["gone", "danger", true], ["unsafe", "danger", true],
    ]);
    expect(seen[1].why).toBe("Its running tasks go on. New ones go elsewhere until it’s done.");
    expect(seen[5].pill).toBe(`No contact since ${serverTime(at, Date.now())}`);
    expect(rowOf("ready").textContent).toContain("0 of 10 tasks running");
    // unknown numbers are absent, never 0
    expect(rowOf("gone").textContent).not.toContain("Processor");
  });

  it("after a box restart: Reconnecting without Remove, then Ready; the long-silent one keeps its time", async () => {
    const since = new Date(2026, 11, 22, 9, 41).getTime();
    const silent = row("old", { state: "unreachable", since });
    const box = await open(listOf([row("fine", { state: "reconnecting" }), silent]));
    expect(button("Remove fine")).toBeNull();
    expect(rowOf("old").textContent).toContain(`No contact since ${serverTime(since, Date.now())}`);
    await box.changed(listOf([row("fine"), silent]));
    expect(rowOf("fine").querySelector(".wm-pill")!.textContent).toBe("Ready");
    expect(button("Remove fine")).toBeTruthy();
    expect(rowOf("old").textContent).toContain(`No contact since ${serverTime(since, Date.now())}`);
  });

  it("tells two servers of one name apart, in the list and in both Remove dialogs", async () => {
    const later = new Date(2026, 11, 25, 9, 15).getTime();
    const box = await open(listOf([row("ubuntu", { id: "one" }), row("ubuntu", { id: "two", addedAt: later, state: "unreachable", since: later })]), {
      serversRemove: () => Promise.resolve({ ok: true, cleanupCommand: "sudo clean" }),
    });
    const added = serverTime(later, Date.now());
    expect(rowOf("two").textContent).toContain(`added ${added}`);
    await press("Remove ubuntu", rowOf("two"));
    expect(dialog()!.textContent).toContain(`The one added ${added}.`);
    await press("Remove", dialog()!);
    expect(dialog()!.textContent).toContain("ubuntu was removed");
    expect(dialog()!.textContent).toContain(`The one added ${added}.`);
    expect(box.api.calls.serversRemove).toEqual([["two"]]);
  });

  it("is read on a change and every 30 s while open, and not once closed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const box = await open();
    const reads = () => box.api.calls.serversList.length;
    expect(reads()).toBe(1);
    await box.changed(listOf([row("alpha")]));
    expect(reads()).toBe(2);
    expect(rows()).toHaveLength(1);
    await act(async () => void vi.advanceTimersByTime(30_000));
    expect(reads()).toBe(3);
    h!.unmount();
    h = null;
    vi.advanceTimersByTime(90_000);
    expect(reads()).toBe(3);
  });

  it("with no server added shows only the box, with no Remove; no command is made before Add server is pressed", async () => {
    let answer!: (l: ServersList) => void;
    const box = await open(listOf(), { serversList: () => new Promise((r) => (answer = r)) });
    expect(document.querySelector('[aria-label="Loading servers"]')).toBeTruthy();
    await act(async () => answer(listOf()));
    expect(all('ul[aria-label="Your servers"] > li')).toEqual([boxRow()]);
    expect([...boxRow().querySelectorAll("b, small, .wm-pill, span:not(.wm-pill), p")].map((e) => e.textContent)).toEqual([
      "my-box", "This box", "Ready", "1 of 4 tasks running", "Processor 20% used", "Memory 40% used", "90 GB disk free",
    ]);
    expect(boxRow().querySelector("button")).toBeNull();
    expect(button("Add server")).toBeTruthy();
    expect(box.api.calls.serversAddCommand).toBeUndefined();
  });

  it("says the box is full at its places, leaves unknown readings out, and keeps it first", async () => {
    await open(listOf([row("alpha")], { box: { ...theBox, running: 4, cpuPct: null, memUsedPct: null, diskFreeGb: null } }));
    expect(all('ul[aria-label="Your servers"] > li')[0]).toBe(boxRow());
    const pill = boxRow().querySelector(".wm-pill")!;
    expect([pill.getAttribute("data-tone"), pill.textContent]).toEqual(["quiet", "Full"]);
    expect(boxRow().querySelector("p")).toBeNull();
    expect(boxRow().textContent).not.toContain("Processor");
  });

  it("says when an added server with the box's name was added", async () => {
    await open(listOf([row("my-box")]));
    expect(rowOf("my-box").textContent).toContain(`added ${serverTime(row("my-box").addedAt, Date.now())}`);
    expect(boxRow().textContent).not.toContain("added");
  });

  it("says why it couldn't load, and Try again reads again", async () => {
    let fail = true;
    await open(listOf(), { serversList: () => (fail ? Promise.reject(new Error("offline")) : Promise.resolve(listOf([row("alpha")]))) });
    expect(text()).toContain("Couldn’t load your servers. The box didn’t answer.");
    fail = false;
    await press("Try again");
    expect(text()).not.toContain("Couldn’t load");
    expect(rows()).toHaveLength(1);
  });

  it("shows the update-your-box note on an older box, with no control", async () => {
    await open(listOf(), { serversList: () => Promise.reject(new Error("unknown rpc channel: servers:list")) });
    expect(text()).toContain("Update your box to use this");
    expect(all("button")).toHaveLength(0);
  });

  it.each([
    ["macos", "Your box runs on a Mac, and servers can’t be added to a Mac box yet."],
    ["no_address", "Servers can’t reach your box: it has no https or Tailscale address. Give it one, then come back here."],
  ] as const)("says why it can't add (%s), beside the disabled button", async (whyNot, why) => {
    const box = await open(listOf([], { canAdd: false, whyNot }));
    expect(text()).toContain(why);
    expect(button("Add server")!.disabled).toBe(true);
    expect(boxRow()).toBeTruthy();
    await box.changed(listOf([row("alpha")], { canAdd: false, whyNot }));
    expect(text()).toContain(why);
    expect(button("Add server")!.disabled).toBe(true);
    expect(rows()).toHaveLength(1);
  });
});

describe("Add server", () => {
  it("shows the three sentences above the command and focuses the heading; Copy says Copied", async () => {
    const box = await open(listOf([row("alpha")]));
    await press("Add server");
    const t = panel()!.textContent!;
    for (const sentence of [
      "While a task runs, anyone with root access on the server can read the temporary Claude login it uses. Your full login stays on your box.",
      "Tasks can use programs on the server that answer on localhost without a password, such as a database.",
      "The code and history of any project you hand off work in can be copied to it.",
    ])
      expect(t.indexOf(sentence)).toBeGreaterThan(-1);
    expect(t.indexOf("can be copied to it")).toBeLessThan(t.indexOf("curl join-1"));
    expect(document.activeElement?.textContent).toBe("Add a server");
    expect(t).not.toContain("Tailscale");
    await press("Copy command");
    expect(box.clipboard).toHaveBeenCalledWith("curl join-1");
    expect(button("Copied")).toBeTruthy();
  });

  it("says a blocked clipboard and selects the command", async () => {
    const box = await open();
    box.clipboard.mockRejectedValue(new Error("blocked"));
    await press("Add server");
    await press("Copy command");
    expect(button("Couldn’t copy. It’s selected: copy it yourself")).toBeTruthy();
    expect(window.getSelection()!.toString()).toBe("curl join-1");
  });

  it("adds the Tailscale sentence", async () => {
    await open(listOf(), { serversAddCommand: () => Promise.resolve({ command: "c", addId: "x", expiresAt: Date.now() + 900_000, tailnetOnly: true }) });
    await press("Add server");
    expect(panel()!.textContent).toContain("Your box is only on Tailscale, so the server must be on the same tailnet.");
  });

  it("says when there is no command, and Try again asks again", async () => {
    let fail = true;
    await open(listOf(), { serversAddCommand: () => (fail ? Promise.reject(new Error("x")) : Promise.resolve({ command: "curl ok", addId: "y", expiresAt: Date.now() + 900_000, tailnetOnly: false })) });
    await press("Add server");
    expect(panel()!.textContent).toContain("Couldn’t get a command: the box didn’t answer.");
    fail = false;
    await press("Try again");
    expect(panel()!.textContent).toContain("curl ok");
  });

  it("follows a join: setting itself up, then the row, the panel closed and the line naming it", async () => {
    const box = await open(listOf([row("alpha")]));
    await press("Add server");
    await press("Copy command"); // the focused control goes when the panel changes
    await box.changed(listOf([row("alpha")], { adding: [joining("add-1", "fresh")] }));
    expect(panel()!.textContent).toContain("fresh is setting itself up. It appears in the list when that’s done.");
    expect(panel()!.textContent).not.toContain("curl");
    expect(document.activeElement?.textContent).toBe("Add a server");
    expect(said()).toBe("");
    expect(rows()).toHaveLength(1);

    await box.changed(listOf([row("alpha"), row("fresh", { addId: "add-1" })]));
    expect(rows()).toHaveLength(2);
    expect(panel()).toBeNull();
    expect(said()).toBe("fresh was added.");
    expect(document.activeElement).toBe(button("Add server"));
  });

  it("says a setup that stopped, at the top, with a new command that Copy copies", async () => {
    const box = await open(listOf([row("alpha")]));
    await press("Add server");
    await box.changed(listOf([row("alpha")], { adding: [joining("add-1", "fresh")] }));
    await box.changed(listOf([row("alpha")]));
    expect(panel()!.textContent).toContain("The setup on fresh stopped. Its terminal says why. Below is a new command for the next try.");
    expect(panel()!.textContent).toContain("curl join-2");
    expect(rows()).toHaveLength(1);
    expect(said()).toBe("The setup on fresh stopped. Its terminal says why."); // announced once, not shown twice
    await press("Copy command");
    expect(box.clipboard).toHaveBeenCalledWith("curl join-2");
  });

  it("repairs a known server: one row, repairing until it has updated, then the line", async () => {
    const box = await open(listOf([row("alpha", { state: "unreachable", since: 1 })]));
    await press("Add server");
    await box.changed(listOf([row("alpha", { state: "unreachable", since: 1 })], { adding: [joining("add-1", "alpha", true)] }));
    expect(panel()!.textContent).toContain("alpha is already here. It’s repairing its connection.");
    await box.changed(listOf([row("alpha", { addId: "add-1", state: "updating" })]));
    expect(panel()!.textContent).toContain("It’s repairing its connection.");
    expect(said()).toBe("");
    await box.changed(listOf([row("alpha", { addId: "add-1" })]));
    expect(panel()).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(said()).toBe("alpha was already here. Its connection is repaired.");
  });

  it("never says repaired of a server that ends not safe for tasks", async () => {
    const box = await open(listOf([row("alpha")]));
    await press("Add server");
    await box.changed(listOf([row("alpha", { addId: "add-1", state: "unused", reason: "not_isolated" })]));
    expect(said()).toBe("alpha is connected again, but it isn’t safe for tasks.");
  });

  it("with the panel closed, only the list and the line tell the end, and the command is not cancelled", async () => {
    const box = await open(listOf([row("alpha")]));
    await press("Add server");
    await box.changed(listOf([row("alpha")], { adding: [joining("add-1", "fresh")] }));
    await press("Close");
    expect(document.activeElement).toBe(button("Add server"));
    await box.changed(listOf([row("alpha"), row("fresh", { addId: "add-1" })]));
    expect(said()).toBe("fresh was added.");
    expect(panel()).toBeNull();
    expect(box.api.calls.serversAddCommand).toHaveLength(1);
  });

  it("with the panel closed, a stopped setup is told on the line and no command is made", async () => {
    const box = await open(listOf());
    await press("Add server");
    await press("Add server"); // closes it
    await box.changed(listOf([], { adding: [joining("add-1", "fresh")] }));
    await box.changed(listOf());
    expect(said()).toBe("The setup on fresh stopped. Its terminal says why.");
    expect(box.api.calls.serversAddCommand).toHaveLength(1);
  });

  it("replaces a command that ran out, says so, and Copy copies the new one; none once closed", async () => {
    const box = await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await act(async () => button("Add server")!.click());
    await act(async () => void (await vi.advanceTimersByTimeAsync(15 * 60_000)));
    expect(panel()!.textContent).toContain("The earlier command ran out. This is a new one, so copy it again.");
    expect(panel()!.textContent).toContain("curl join-2");
    await act(async () => button("Copy command")!.click());
    expect(box.clipboard).toHaveBeenCalledWith("curl join-2");
    await act(async () => button("Close")!.click());
    await act(async () => void (await vi.advanceTimersByTimeAsync(60 * 60_000)));
    expect(box.api.calls.serversAddCommand).toHaveLength(2);
  });

  it("replaces a command found to have run out at any read of the list, should the timer be late (a computer that slept)", async () => {
    const box = await open();
    await press("Add server");
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
    await box.changed(listOf());
    later.mockRestore();
    expect(panel()!.textContent).toContain("curl join-2");
    expect(panel()!.textContent).not.toContain("curl join-1");
  });

  it("Escape closes the panel and returns to Add server, without reaching the window's own Escape", async () => {
    await open();
    const outer = vi.fn();
    document.addEventListener("keydown", outer, true); // how Settings listens
    await press("Add server");
    await escape();
    document.removeEventListener("keydown", outer, true);
    expect(panel()).toBeNull();
    expect(outer).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button("Add server"));
  });
});

describe("Remove", () => {
  const two = () => listOf([row("alpha", { running: 2 }), row("beta")]);

  it("confirms, shows Removing, then says it went when the row goes", async () => {
    const box = await open(two());
    await press("Remove alpha");
    expect(dialog()!.textContent).toContain("Its 2 running tasks finish first, and it gets no new ones. Then Manta deletes everything it put there. Your own programs and files stay.");
    box.box.list = listOf([row("alpha", { running: 2, state: "removing" }), row("beta")]);
    await press("Remove", dialog()!);
    expect(box.api.calls.serversRemove).toEqual([["alpha"]]);
    expect(rowOf("alpha").querySelector(".wm-pill")!.textContent).toBe("Removing");
    expect(rowOf("alpha").querySelector(".manta-servers-remove")).toBeNull();
    expect(document.activeElement?.textContent).toBe("alpha");
    await box.changed(listOf([row("beta")]));
    expect(said()).toBe("alpha was removed. Nothing of Manta is left on it.");
    expect(document.activeElement).toBe(button("Add server"));
  });

  it("names the unsaved tasks, five and how many more, and says they are lost", async () => {
    await open(listOf([row("alpha", { unsaved: ["t1", "t2", "t3", "t4", "t5", "t6", "t7"] })]));
    await press("Remove alpha");
    const d = dialog()!;
    expect([...d.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["t1", "t2", "t3", "t4", "t5", "and 2 more"]);
    expect(d.textContent).toContain("This work is on that server only and will be lost:");
    expect(button("Remove and lose this work", d)).toBeTruthy();
    await press("Cancel", d);
    expect(rows()).toHaveLength(1);
  });

  it.each([
    ["in contact", row("alpha", { unsaved: null }), "Manta can’t tell right now if some work is only on this server. If there is, it will be lost."],
    ["silent", row("alpha", { unsaved: null, state: "unreachable", since: 1 }), "Manta can’t tell right now if some work is only on that server. If there is, it’s deleted when you run the command"],
  ])("says so when the box can't tell what work is only there (%s)", async (_name, server, line) => {
    await open(listOf([server]));
    await press("Remove alpha");
    expect(dialog()!.textContent).toContain(line);
  });

  it("doesn't say a server is clean when it was silent before its row went", async () => {
    const box = await open(two());
    await press("Remove alpha");
    await press("Remove", dialog()!);
    await box.changed(listOf([row("alpha", { state: "removing", since: 1 }), row("beta")]));
    await box.changed(listOf([row("beta")]));
    expect(said()).toBe("alpha was removed.");
  });

  it("with no contact shows the clean-up command, which only Done closes", async () => {
    const box = await open(listOf([row("alpha", { state: "unreachable", since: 1, running: 1, unsaved: ["Speed up the export"] })]), {
      serversRemove: () => Promise.resolve({ ok: true, cleanupCommand: "sudo clean-it" }),
    });
    await press("Remove alpha");
    expect(dialog()!.textContent).toContain("Manta has no contact with it, so it can’t clean it up. Its access ends now. Its task is stopped. Your chat is told and can continue it from its last saved work. Next you get a command to clean it up yourself.");
    expect(dialog()!.textContent).toContain("It’s deleted when you run the command, or 7 days after the server is back online:");
    box.box.list = listOf();
    await press("Remove", dialog()!);
    const d = dialog()!;
    expect(d.textContent).toContain("sudo clean-it");
    expect(document.activeElement).toBe(button("Copy command", d));
    expect(said()).toBe("alpha was removed.");
    await escape(button("Done", d)!);
    await act(async () => (d.parentElement as HTMLElement).click());
    await h!.flush();
    expect(text()).toContain("sudo clean-it");
    await press("Copy command", d);
    expect(box.clipboard).toHaveBeenCalledWith("sudo clean-it");
    await press("Done", d);
    expect(document.activeElement).toBe(button("Add server"));
  });

  it.each([
    ["the box doesn't answer", () => Promise.reject(new Error("x")), "Couldn’t remove alpha: the box didn’t answer. Try again."],
    ["the box refuses", () => Promise.resolve({ ok: false, code: "reconnecting", message: "Try again in a minute." }), "Couldn’t remove alpha. Try again in a minute."],
  ])("leaves the row as it was and says so when %s", async (_name, serversRemove, line) => {
    await open(two(), { serversRemove });
    await press("Remove alpha");
    await press("Remove", dialog()!);
    expect(said()).toBe(line);
    expect(rowOf("alpha").querySelector(".wm-pill")!.textContent).toBe("Ready");
    expect(button("Remove alpha")!.disabled).toBe(false);
  });
});

describe("an own server's tasks at once", () => {
  const field = () => rowOf("two").querySelector<HTMLInputElement>("#limit-two-tasks");
  const status = () => rowOf("two").querySelector("#limit-two-tasks-status")!.textContent;
  async function save(value: string) {
    const el = field()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void el.form!.requestSubmit());
    await h!.flush();
  }
  const two = (over: Partial<ServerRow> = {}) => row("two", { places: 4, memoryPlaces: 4, maxTasks: null, ...over });
  const MEMORY = "Its memory is enough for only 4 tasks at once, so it runs no more than that.";

  it("shows what its memory allows until set, saves for that server, and says when memory holds it back", async () => {
    const set = vi.fn(async (_key: string, value: number, _id?: string) => {
      box.box.list = listOf([two({ maxTasks: value, places: Math.min(value, 4) })]);
      return { ok: true };
    });
    const box = await open(listOf([two()]), { serversSetLimit: set });
    expect(field()!.value).toBe("4");
    await save("2");
    expect(set.mock.calls).toEqual([["serverTasks", 2, "two"]]);
    expect([field()!.value, status()]).toEqual(["2", "Saved"]);
    expect(rowOf("two").textContent).toContain("0 of 2 tasks running");
    expect(rowOf("two").textContent).not.toContain("Its memory is enough");
    await save("9");
    expect(rowOf("two").textContent).toContain("0 of 4 tasks running");
    expect(rowOf("two").textContent).toContain(MEMORY);
  });

  it("says why a save failed", async () => {
    await open(listOf([two()]), { serversSetLimit: async () => ({ ok: false, code: "failed", message: "Manta could not save this limit. Try again." }) });
    await save("2");
    expect(status()).toBe("Manta could not save this limit. Try again.");
  });

  it("has no field on an older box, which can't save one", async () => {
    await open(listOf([row("two")]));
    expect(field()).toBeNull();
  });
});
