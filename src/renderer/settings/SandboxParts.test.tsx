// @vitest-environment jsdom
//
// Settings → Servers, the Sandboxes section: the acceptance of docs/superpowers/specs/2026-12-26-freestyle-on-servers-page.md on
// fixtures. Clock times are worded by the computer's own locale and zone, so they are built the same way here.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { Sandbox, ServersList } from "../../shared/servers";
import { mount, installMockApi, type Harness } from "../testHarness";
import { ServersCard } from "./ServersCard";
import { serverTime } from "./serversView";

const NOW = Date.parse("2026-12-26T12:30:00Z");
const at = (s: string) => Date.parse(`${s}Z`);
const clock = (ms: number) => serverTime(ms, NOW);
const day = (d: string, usd: number, hours: number) => ({ day: d, usd, hours });
const task = (n: number) => ({ title: `Task ${n}`, project: "web-shop", deleteAt: at(`2026-12-31T1${n}:20:00`) });

const sandbox = (over: Partial<Sandbox> = {}): Sandbox => ({
  id: "freestyle", name: "Freestyle", secret: "MANTA_FREESTYLE_KEY", state: "ready", running: 8, maxRunning: 16, todayUsd: 12.40, dailyUsd: 60,
  each: { cores: 2, memoryGb: 4, hourUsd: 0.134992 },
  usage: { from: at("2026-12-24T09:00:00"), days: [day("2026-12-24", 24.60, 100), day("2026-12-25", 31.20, 120), day("2026-12-26", 12.40, 50)] },
  unsaved: { count: 15, first: [1, 2, 3, 4, 5].map(task) },
  ...over,
});
/** Nothing recorded and nothing left on it. */
const fresh = (over: Partial<Sandbox> = {}): Sandbox => sandbox({ running: 0, maxRunning: 5, todayUsd: 0, dailyUsd: 5, usage: { from: NOW, days: [] }, unsaved: { count: 0, first: [] }, ...over });
const listOf = (sandboxes?: Sandbox[]): ServersList => ({
  canAdd: true, servers: [], adding: [], box: { name: "my-box", running: 0, places: 4, cpuPct: null, memUsedPct: null, diskFreeGb: null },
  ...(sandboxes ? { sandboxes } : {}),
});

let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
  vi.useRealTimers();
  document.body.replaceChildren();
});

async function open(list: ServersList, api: Record<string, unknown> = {}) {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
  const box = { list };
  installMockApi({ serversList: () => Promise.resolve(box.list), onServersChanged: () => () => {}, ...api });
  h = mount(<ServersCard />);
  await h.flush();
  return box;
}
const section = () => h!.container.querySelector<HTMLElement>('section[aria-labelledby="sandboxes-h"]');
const panels = () => [...h!.container.querySelectorAll<HTMLElement>("li[data-sandbox-id]")];
const texts = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)].map((e) => e.textContent!.replace(/\s+/g, " ").trim());
const shown = () => {
  const p = panels()[0];
  return {
    pill: p.querySelector(".wm-pill")!.textContent,
    tone: p.querySelector(".wm-pill")!.getAttribute("data-tone"),
    line: p.querySelector("p.wm-sandbox-line")?.textContent ?? "",
    reading: texts(p, ".wm-sandbox-head .mt-1 > span"),
  };
};

describe("a provider's panel", () => {
  it("shows its figures, days, unsaved work and price at once, with nothing to press", async () => {
    await open(listOf([sandbox()]));
    const p = panels()[0];
    expect(texts(p, "b[data-server-name], .wm-pill")).toEqual(["Freestyle", "Ready"]);
    expect(shown().reading).toEqual(["8 of 16 running"]);
    expect(texts(p, ".wm-sandbox-figs > span")).toEqual(["$68.20 since 24 Dec", "270 h agent hours", "$0.25 per agent hour"]);
    const [days, unsaved] = [...p.querySelectorAll("table")];
    expect(texts(days, "caption, thead th")).toEqual(["Freestyle: usage by day", "Day", "Cost", "Agent Hours", "Per hour"]);
    expect([...days.querySelectorAll("tbody tr")].map((r) => texts(r, "th, td"))).toEqual([
      ["Today (limit $60)", "$12.40", "50 h", "$0.25"],
      ["25 Dec", "$31.20", "120 h", "$0.26"],
      ["24 Dec", "$24.60", "100 h", "$0.25"],
    ]);
    expect(texts(unsaved, "thead th")).toEqual(["15 tasks with unsaved work", "Deleted on"]);
    expect(texts(unsaved, "tbody tr")).toHaveLength(5);
    expect(texts(unsaved.querySelector("tbody tr")!, "th, td")).toEqual(["Task 1 web-shop", clock(at("2026-12-31T11:20:00"))]);
    expect(unsaved.querySelectorAll('tbody th[scope="row"]')).toHaveLength(5);
    expect(p.textContent).toContain("10 more later. To keep one, ask Manta to continue the task.");
    expect(p.textContent).toContain("Each sandbox: 2 cores, 4 GB memory, about $0.13 an hour. Costs are from list prices, not an invoice.");
    // today's spend against the limit stands once
    expect(p.textContent!.match(/\$60/g)).toHaveLength(1);
    expect(p.querySelector("button, a, input, summary")).toBeNull();
  });

  const KEY = "MANTA_FREESTYLE_KEY";
  const reading = ["8 of 16 running"];
  const nextDay = () => new Date(at("2026-12-27T00:00:00")).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  it.each<[string, Sandbox, string, string, () => string, string[]]>([
    ["off, no key", fresh({ state: "off" }), "Off", "quiet", () => `To turn it on, save your API key in Settings → Secrets as ${KEY}. It starts with a limit of $5 a day.`, []],
    ["off, has usage", sandbox({ state: "off" }), "Off", "quiet", () => `Save the key again in Settings → Secrets as ${KEY} to turn it back on.`, []],
    ["off in settings", fresh({ state: "off", why: "settings" }), "Off", "quiet", () => "Turned off in your box’s settings. Ask Manta to turn it on.", []],
    ["no address", fresh({ state: "no_address" }), "Can’t be used", "warn", () => "Your key is saved, but your box has no public address that sandboxes can reach.", []],
    ["unknown", fresh({ state: "unknown" }), "Not known now", "warn", () => "Your box can’t read what Freestyle is doing right now.", []],
    ["switching", sandbox({ state: "switching" }), "Changing key", "run", () => "New tasks go elsewhere until the new key is in use.", reading],
    ["key refused", sandbox({ state: "key_refused" }), "Key refused", "danger", () => `New tasks go elsewhere. Save a working key in Settings → Secrets as ${KEY}.`, reading],
    ["key file refused", sandbox({ state: "key_refused", keyFile: true }), "Key refused", "danger", () => "New tasks go elsewhere. Replace the key in the file your box’s settings name.", reading],
    ["account full", sandbox({ state: "account_full", until: at("2026-12-26T12:40:00") }), "Account limit reached", "warn", () => `Freestyle gives your account no more sandboxes. New tasks go elsewhere. Manta tries again at ${clock(at("2026-12-26T12:40:00"))}.`, reading],
    ["full", sandbox({ state: "full", running: 16 }), "Full", "quiet", () => "", ["16 of 16 running"]],
    ["daily limit", sandbox({ state: "daily_limit" }), "Daily limit reached", "warn", () => `The running tasks could use up today’s $60. New tasks go elsewhere for now. A new day starts at ${nextDay()}.`, reading],
    ["ready", sandbox(), "Ready", "ok", () => "", reading],
    ["a newer box's state", sandbox({ state: "brand_new" as Sandbox["state"] }), "Not taking tasks", "warn", () => "New tasks go elsewhere.", reading],
  ])("%s: its pill, line and reading, and no button", async (_name, entry, pill, tone, line, readings) => {
    await open(listOf([entry]));
    expect(shown()).toEqual({ pill, tone, line: line(), reading: readings });
    expect(panels()[0].querySelector("button")).toBeNull();
  });

  it("unreachable: says since when", async () => {
    const since = at("2026-12-26T12:02:00");
    await open(listOf([sandbox({ state: "unreachable", since })]));
    expect(shown()).toEqual({ pill: `No contact since ${clock(since)}`, tone: "danger", line: "New tasks go elsewhere. Manta keeps trying.", reading });
  });

  it("off, no address or unknown with no usage is the name line and the state line alone", async () => {
    await open(listOf([fresh({ state: "off" })]));
    expect(panels()[0].querySelector("table, .wm-sandbox-figs")).toBeNull();
    expect(panels()[0].textContent).not.toContain("Each sandbox");
  });

  it("off with usage says only Today, and how to keep work", async () => {
    await open(listOf([sandbox({ state: "off", unsaved: { count: 1, first: [task(1)] } })]));
    expect(texts(panels()[0], "tbody th")[0]).toBe("Today");
    expect(panels()[0].textContent).toContain("To keep it, save the key again, then ask Manta to continue the task.");
  });

  it.each([
    [0, 0, ""],
    [1, 1, "1 task with unsaved work"],
    [5, 5, "5 tasks with unsaved work"],
    [15, 5, "15 tasks with unsaved work"],
  ])("%i unsaved", async (count, rows, heading) => {
    await open(listOf([sandbox({ unsaved: { count, first: [1, 2, 3, 4, 5].slice(0, rows).map(task) } })]));
    const table = panels()[0].querySelector(".wm-sandbox-unsaved");
    expect(table?.querySelector("thead th")?.textContent ?? "").toBe(heading);
    expect(table?.querySelectorAll("tbody tr").length ?? 0).toBe(rows);
    expect(panels()[0].textContent!.includes("10 more later")).toBe(count === 15);
    expect(panels()[0].textContent!.includes("To keep it,")).toBe(count === 1);
  });

  it("nothing ever ran: says so, with today's spend as a reading", async () => {
    await open(listOf([fresh()]));
    expect(texts(panels()[0], ".wm-sandbox-figs")).toEqual(["Nothing has run here yet"]);
    expect(shown().reading).toEqual(["0 of 5 running", "$0.00 of $5 today"]);
    expect(panels()[0].querySelector("table")).toBeNull();
  });

  it("on the first day has no day table, and counts since a time", async () => {
    const from = at("2026-12-26T12:05:00");
    await open(listOf([sandbox({ todayUsd: 14.1, usage: { from, days: [day("2026-12-26", 1.71, 11.4)] }, unsaved: { count: 0, first: [] } })]));
    expect(shown().reading).toEqual(["8 of 16 running", "$14.10 of $60 today"]);
    expect(texts(panels()[0], ".wm-sandbox-figs > span").slice(0, 2)).toEqual([`$1.71 since ${clock(from)} today`, "11 h agent hours"]);
    expect(panels()[0].querySelector("table")).toBeNull();
  });

  it.each<Sandbox["state"]>(["off", "no_address", "unknown"])("%s and never used: its name and state lines, however old the ledger", async (state) => {
    await open(listOf([fresh({ state, usage: { from: at("2026-11-01T00:00:00"), days: [] } })]));
    const p = panels()[0];
    expect(p.querySelector("table, .wm-sandbox-figs")).toBeNull();
    expect(shown().reading).toEqual([]);
    expect(p.textContent).not.toContain("Each sandbox");
  });

  it("after 30 days of history: the last 30 days, 7 days of them in the table; under an hour no price per hour", async () => {
    await open(listOf([sandbox({ usage: { from: at("2026-11-01T00:00:00"), days: [day("2026-12-26", 0.24, 0.5)] }, unsaved: { count: 0, first: [] } })]));
    expect(texts(panels()[0], ".wm-sandbox-figs > span")).toEqual(["$0.24 last 30 days", "0.5 h agent hours", "— per agent hour"]);
    const rows = [...panels()[0].querySelectorAll("table tbody tr")];
    expect(rows).toHaveLength(7);
    expect(texts(rows[1], "th, td")).toEqual(["25 Dec", "$0.00", "0 h", "—"]);
  });

  it("usage that can't be read has no figures and no day table", async () => {
    await open(listOf([sandbox({ usage: null })]));
    expect(panels()[0].querySelector(".wm-sandbox-figs")).toBeNull();
    expect(panels()[0].querySelectorAll("table")).toHaveLength(1);
    expect(shown().reading).toEqual(["8 of 16 running", "$12.40 of $60 today"]);
  });
});

describe("the section", () => {
  it("three providers make three panels, by name, each with its own figures", async () => {
    const other = (name: string, usd: number) => sandbox({ id: name, name, secret: `${name}_KEY`, usage: { from: at("2026-12-24T00:00:00"), days: [day("2026-12-26", usd, 2)] }, unsaved: { count: 0, first: [] } });
    await open(listOf([other("Zed", 3), sandbox(), other("Acme", 1)]));
    expect(panels().map((p) => [texts(p, "b[data-server-name]")[0], texts(p, ".wm-sandbox-figs b")[0]])).toEqual([["Acme", "$1.00"], ["Freestyle", "$68.20"], ["Zed", "$3.00"]]);
  });

  it("no provider's name is written in the page's code", () => {
    for (const file of ["ServersCard.tsx", "ServersParts.tsx", "SandboxParts.tsx", "serversView.ts"]) {
      expect(readFileSync(join(process.cwd(), "src/renderer/settings", file), "utf8"), file).not.toMatch(/freestyle(?!-mockup|-on-servers)/i);
    }
  });

  it("an older box: says to update it, under the Sandboxes heading", async () => {
    await open(listOf());
    expect(section()!.textContent).toBe("SandboxesUpdate your box to see sandboxes here");
  });

  it("loads with one skeleton panel", async () => {
    await open(listOf(), { serversList: () => new Promise(() => {}) });
    expect(section()!.querySelectorAll('ul[aria-label="Loading sandboxes"] > li')).toHaveLength(1);
  });

  it("is not there when the list couldn't load", async () => {
    await open(listOf(), { serversList: () => Promise.reject(new Error("offline")) });
    expect(section()).toBeNull();
  });

  it("the 30-second refresh updates the figures without moving focus or announcing them", async () => {
    const box = await open(listOf([sandbox()]));
    const add = h!.container.querySelector<HTMLButtonElement>(".manta-servers-add")!;
    add.focus();
    box.list = listOf([sandbox({ running: 9 })]);
    await act(async () => void vi.advanceTimersByTime(30_000));
    await h!.flush();
    expect(shown().reading).toEqual(["9 of 16 running"]);
    expect(document.activeElement).toBe(add);
    expect(section()!.querySelector('[role="status"], [role="alert"], [aria-live]')).toBeNull();
  });
});
