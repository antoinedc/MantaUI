// @vitest-environment jsdom
//
// Settings → Research sources (spec docs/superpowers/specs/2026-11-28-research-layer.md US1; design docs/screens/research/sources.html and
// decisions.md): one ordered list the box owns, wired to `research:sources-list|save|test`. Every acceptance criterion of the page has a
// test here; every press reports its outcome.

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { act } from "react";
import type { ResearchSource, ResearchSourcesList } from "../../shared/types";
import { installDialogPolyfill, mountWithMockApi, type Harness, type MockApi } from "../testHarness";
import { ResearchSourcesCard } from "./ResearchSourcesCard";

const BUILTIN_IDS = ["web", "github", "packages", "stackoverflow", "hn", "reddit", "arxiv", "x"];
const NAMES: Record<string, string> = { web: "Web search", github: "GitHub", packages: "Packages (deps.dev)", stackoverflow: "Stack Overflow", hn: "Hacker News", reddit: "Reddit", arxiv: "arXiv", x: "X" };
const builtin = (id: string, over: Partial<ResearchSource> = {}): ResearchSource => ({
  id, builtin: true, enabled: true, private: false, name: NAMES[id], description: `${NAMES[id]} description`, kind: "builtin", secretRefs: [], missingSecrets: [], addedBy: "builtin", ...over,
});
const bookface = (over: Partial<ResearchSource> = {}): ResearchSource => ({
  id: "bookface", builtin: false, enabled: true, private: true, name: "Bookface (YC) search", description: "YC's private founder forum.", kind: "command",
  command: ["/home/dev/.yc/bin/yc", "search", "{query}"], env: { YC_TOKEN: "{secret:YC_TOKEN}" }, secretRefs: ["YC_TOKEN"], missingSecrets: [], addedBy: "migration", ...over,
});
const posts = (over: Partial<ResearchSource> = {}): ResearchSource => bookface({ id: "bookface-posts", name: "Bookface posts", description: "Full posts.", command: ["/home/dev/.yc/bin/yc", "posts", "{query}"], ...over });
const wiki = (n: number): ResearchSource => bookface({ id: `wiki-${n}`, name: `Team wiki ${n}`, kind: "url", command: undefined, env: undefined, url: "https://wiki.example/api?q={query}", headers: {}, secretRefs: [], addedBy: "user" });
const defaults = (over: Record<string, Partial<ResearchSource>> = {}): ResearchSource[] => BUILTIN_IDS.map((id) => builtin(id, over[id]));
const migrated = (): ResearchSourcesList => ({
  sources: [bookface(), posts(), ...defaults()],
  notices: ["Sources moved from the Architect are private; make one public here if you want"],
});

const MOVED = "Sources moved from the Architect are private; make one public here if you want";

describe("Settings → Research sources", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let secretsOpened: (string | undefined)[] = [];
  beforeAll(installDialogPolyfill);
  afterEach(() => {
    h?.unmount();
    h = null;
    secretsOpened = [];
    localStorage.clear();
    document.querySelectorAll("dialog").forEach((d) => d.remove());
  });
  afterAll(() => document.body.replaceChildren());

  async function open(list: ResearchSourcesList | (() => Promise<ResearchSourcesList>) = migrated(), overrides: Record<string, unknown> = {}) {
    ({ h, api } = await mountWithMockApi(<ResearchSourcesCard onOpenSecrets={(name) => secretsOpened.push(name)} />, {
      researchSourcesList: typeof list === "function" ? list : () => Promise.resolve(list),
      researchSourcesSave: () => Promise.resolve({ ok: true }),
      researchSourcesTest: () => Promise.resolve({ ok: true, ms: 1400, count: 8, first: { title: "How we priced our seed round" }, sample: "x".repeat(300) }),
      secretsList: () => Promise.resolve([{ id: "1", key: "YC_TOKEN", scope: "shared" }, { id: "2", key: "GITHUB_TOKEN", scope: "shared" }, { id: "3", key: "ONLY_HERE", scope: "session" }]),
      ...overrides,
    }));
    return h;
  }
  const q = <T extends HTMLElement>(sel: string, root: ParentNode = document.body) => root.querySelector(sel) as T | null;
  const rows = () => [...document.body.querySelectorAll<HTMLElement>('[data-testid="research-source"]')];
  const ids = () => rows().map((r) => r.dataset.id);
  const row = (id: string) => rows().find((r) => r.dataset.id === id)!;
  const byLabel = <T extends HTMLElement>(root: ParentNode, label: string) => root.querySelector(`[aria-label="${label}"]`) as T | null;
  const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
  const saveCalls = () => (api.calls.researchSourcesSave ?? []).map((c) => (c[0] as { sources: { id: string; enabled: boolean }[] }).sources);
  async function click(el: HTMLElement | null | undefined) {
    expect(el, "expected the control to exist").toBeTruthy();
    await act(async () => {
      el!.click();
    });
    await h!.flush();
  }
  function type(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
    expect(el, "expected the field to exist").toBeTruthy();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    act(() => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const dialog = () => q<HTMLDialogElement>('dialog[data-testid="source-dialog"]');
  const field = (name: string) => dialog()!.querySelector<HTMLInputElement & HTMLTextAreaElement>(`[data-field="${name}"]`);
  const status = () => text(q('[data-testid="research-saved"]'));
  const announce = () => text(q('[data-testid="research-announce"]'));

  const fillUrlSource = () => {
    type(field("name"), "Team wiki");
    type(field("desc"), "Our internal docs.");
    act(() => [...dialog()!.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((b) => text(b) === "Web address")!.click());
    type(field("url"), "https://wiki.example/api?q={query}");
  };

  describe("the list", () => {
    it("ideal (AC-1.1): the migrated sources lead, labelled Private, above the eight defaults in order; the notice carries the exact sentence", async () => {
      await open();
      expect(ids()).toEqual(["bookface", "bookface-posts", ...BUILTIN_IDS]);
      expect(text(row("bookface"))).toContain("Private");
      expect(text(row("bookface-posts"))).toContain("Private");
      expect(text(row("web"))).toContain("Outside");
      expect(text(row("bookface"))).toContain("Moved from the Architect");
      expect(text(row("bookface"))).toContain("/home/dev/.yc/bin/yc search {query}");
      expect(text(row("github"))).toContain("Built in");
      expect(text(q('[data-testid="research-notice"]'))).toContain(MOVED);
      expect(text(q('[data-testid="research-notice"]'))).toContain("Every agent can search them now");
      expect(text(q('[data-testid="research-notice"]'))).toContain("Bookface (YC) search");
      expect(text(document.body)).toContain("2 of 20 of your own");
    });

    it("each position is a plain number (no dead drag handle), and the list is an ordered list named by its heading", async () => {
      await open();
      const ol = q<HTMLOListElement>("ol")!;
      expect(ol.getAttribute("aria-labelledby")).toBeTruthy();
      expect(document.getElementById(ol.getAttribute("aria-labelledby")!)!.textContent).toBe("Sources, in priority order");
      expect(text(row("bookface").querySelector('[data-testid="source-position"]'))).toBe("1");
      expect(text(row("web").querySelector('[data-testid="source-position"]'))).toBe("3");
      expect(row("web").querySelector("button[aria-label^='Reorder']")).toBeNull();
    });

    it("renames and a skipped entry (AC-1.14, AC-1.15): one line per note, as the box wrote it", async () => {
      await open({
        sources: [bookface({ id: "packages-mine", name: "Our package registry" }), ...defaults()],
        notices: ["Renamed because a built-in source took the id: packages → packages-mine, stackoverflow → stackoverflow-mine", "source \"yc-jobs\": {query} must appear exactly once in the url", MOVED],
      });
      const items = [...document.querySelectorAll('[data-testid="research-notice"] li')].map(text);
      expect(items).toHaveLength(3);
      expect(items[0]).toContain("packages → packages-mine");
      expect(items[0]).toContain("stackoverflow → stackoverflow-mine");
      expect(items[1]).toContain("yc-jobs");
      expect(items[2]).toBe(MOVED);
    });

    it("hiding the notice is per device and remembered until the notes change", async () => {
      await open();
      await click(byLabel(document.body, "Hide this note"));
      expect(q('[data-testid="research-notice"]')).toBeNull();
      h!.unmount();
      await open();
      expect(q('[data-testid="research-notice"]')).toBeNull();
      h!.unmount();
      await open({ ...migrated(), notices: ["Renamed because a built-in source took the id: packages → packages-mine"] });
      expect(q('[data-testid="research-notice"]')).toBeTruthy();
    });

    it("a fresh box (AC-1.3): the defaults only, an empty hint with Add source, and '0 of 20 of your own'", async () => {
      await open({ sources: defaults(), notices: [] });
      expect(ids()).toEqual(BUILTIN_IDS);
      expect(rows().every((r) => text(r).includes("Outside"))).toBe(true);
      expect(text(q('[data-testid="research-empty"]'))).toContain("No sources of your own yet.");
      expect(text(document.body)).toContain("0 of 20 of your own");
      expect(q('[data-testid="research-notice"]')).toBeNull();
      await click(q('[data-testid="research-empty"] button'));
      expect(dialog()?.hasAttribute("open")).toBe(true);
    });

    it("loading: skeleton rows with aria-busy until the box answers", async () => {
      let resolve!: (l: ResearchSourcesList) => void;
      await open(() => new Promise<ResearchSourcesList>((r) => (resolve = r)));
      expect(q('[data-testid="research-loading"]')!.getAttribute("aria-busy")).toBe("true");
      expect(rows()).toHaveLength(0);
      await act(async () => resolve(migrated()));
      await h!.flush();
      expect(q('[data-testid="research-loading"]')).toBeNull();
      expect(rows()).toHaveLength(10);
    });

    it("an error: the alert names it and Try again asks again", async () => {
      let calls = 0;
      await open(() => (++calls === 1 ? Promise.reject(new Error("Couldn't reach the box. Check that it's running, then try again.")) : Promise.resolve(migrated())));
      const alert = q('[role="alert"]')!;
      expect(text(alert)).toContain("Couldn't load research sources.");
      expect(text(alert)).toContain("Couldn't reach the box.");
      await click([...alert.querySelectorAll("button")].find((b) => text(b) === "Try again"));
      expect(calls).toBe(2);
      expect(rows()).toHaveLength(10);
    });

    it("a damaged store the box reports: the same alert with the box's sentence, no list", async () => {
      await open({ sources: [], notices: [], error: "The research sources file couldn't be read." });
      expect(text(q('[role="alert"]'))).toContain("The research sources file couldn't be read.");
      expect(rows()).toHaveLength(0);
    });

    it("an older box (unknown channel): the update note and no controls", async () => {
      await open(() => Promise.reject(new Error("unknown rpc channel: research:sources-list")));
      expect(text(q('[role="note"]'))).toContain("Update the box to manage research sources here. Until then only the Architect searches sources of your own.");
      expect(rows()).toHaveLength(0);
      expect(q('[role="switch"]')).toBeNull();
    });
  });

  describe("reorder", () => {
    it("↓ on row 1 saves the whole new order, keeps focus on the control and announces the new position (AC-1.4)", async () => {
      await open();
      const down = byLabel<HTMLButtonElement>(row("bookface"), "Move Bookface (YC) search down")!;
      down.focus();
      await click(down);
      expect(ids().slice(0, 3)).toEqual(["bookface-posts", "bookface", "web"]);
      expect(saveCalls()).toHaveLength(1);
      expect(saveCalls()[0].map((s) => s.id)).toEqual(["bookface-posts", "bookface", ...BUILTIN_IDS]);
      expect(saveCalls()[0].find((s) => s.id === "web")).toEqual({ id: "web", enabled: true });
      expect(announce()).toBe("Bookface (YC) search moved to position 2 of 10");
      expect(status()).toBe("Saved");
      expect(document.activeElement).toBe(byLabel(row("bookface"), "Move Bookface (YC) search down"));
    });

    it("↑ is disabled on the first row and ↓ on the last; at the edge focus moves to the other arrow instead of vanishing", async () => {
      await open();
      expect(byLabel<HTMLButtonElement>(row("bookface"), "Move Bookface (YC) search up")!.disabled).toBe(true);
      expect(byLabel<HTMLButtonElement>(row("x"), "Move X down")!.disabled).toBe(true);
      const down = byLabel<HTMLButtonElement>(row("arxiv"), "Move arXiv down")!;
      down.focus();
      await click(down);
      expect(ids().slice(-2)).toEqual(["x", "arxiv"]);
      expect(byLabel<HTMLButtonElement>(row("arxiv"), "Move arXiv down")!.disabled).toBe(true);
      expect(document.activeElement).toBe(byLabel(row("arxiv"), "Move arXiv up"));
    });

    it("a save that fails puts the list back and says why", async () => {
      await open(migrated(), { researchSourcesSave: () => Promise.resolve({ ok: false, error: "Two sources share the id \"x\"" }) });
      await click(byLabel(row("bookface"), "Move Bookface (YC) search down"));
      expect(ids().slice(0, 2)).toEqual(["bookface", "bookface-posts"]);
      expect(status()).toBe("Couldn't save the new order: Two sources share the id \"x\". The list is back to how it was; try again.");
      expect(q('[data-testid="research-saved"]')!.getAttribute("data-tone")).toBe("error");
    });

    it("a save the box never answers is the same failure, in plain words", async () => {
      await open(migrated(), { researchSourcesSave: () => Promise.reject(new Error("network down")) });
      await click(byLabel(row("web"), "Move Web search up"));
      expect(ids().slice(0, 3)).toEqual(["bookface", "bookface-posts", "web"]);
      expect(status()).toBe("Couldn't save the new order: the box didn't answer. The list is back to how it was; try again.");
    });
  });

  describe("the box's list changed since the page loaded", () => {
    const stale = "The list changed since this page loaded, so nothing was saved. It was reloaded; try again.";
    const before: ResearchSourcesList = { ...migrated(), version: "v1" };
    const after: ResearchSourcesList = { sources: [wiki(1), ...migrated().sources], notices: [], version: "v2" };
    function box() {
      let loads = 0;
      const sent: (string | undefined)[] = [];
      return {
        sent,
        list: () => Promise.resolve(loads++ === 0 ? before : after),
        save: (input: { version?: string }) => {
          sent.push(input.version);
          return Promise.resolve(input.version === "v1" ? { ok: false, stale: true, error: stale } : { ok: true, version: `v${sent.length + 1}` });
        },
      };
    }

    it("a switch: refused with the box's sentence, the list reloads, and the next save is based on it", async () => {
      const b = box();
      await open(b.list, { researchSourcesSave: b.save });
      await click(byLabel<HTMLButtonElement>(row("web"), "Search Web search"));
      expect(status()).toBe(stale);
      expect(ids()).toEqual(["wiki-1", "bookface", "bookface-posts", ...BUILTIN_IDS]);
      await click(byLabel<HTMLButtonElement>(row("web"), "Search Web search"));
      await click(byLabel<HTMLButtonElement>(row("github"), "Search GitHub"));
      expect(b.sent).toEqual(["v1", "v2", "v3"]);
      expect(status()).toBe("Saved");
    });

    it("the add form: the sentence shows in the form, what was typed stays, and the list behind it reloads", async () => {
      const b = box();
      await open(b.list, { researchSourcesSave: b.save });
      await click(q(".manta-research-add"));
      fillUrlSource();
      await click(dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]'));
      expect(text(dialog())).toContain(stale);
      expect(field("name")!.value).toBe("Team wiki");
      expect(ids()).toContain("wiki-1");
      await click(dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]'));
      expect(b.sent).toEqual(["v1", "v2"]);
      expect(ids()).toContain("wiki-1");
      expect(ids()).toContain("team-wiki");
    });
  });

  describe("on / off", () => {
    it("toggling calls save with that row's switch flipped, then says Saved and what it did", async () => {
      await open();
      const sw = byLabel<HTMLButtonElement>(row("github"), "Search GitHub")!;
      expect(sw.getAttribute("aria-checked")).toBe("true");
      await click(sw);
      expect(saveCalls()[0].find((s) => s.id === "github")).toEqual({ id: "github", enabled: false });
      expect(byLabel(row("github"), "Search GitHub")!.getAttribute("aria-checked")).toBe("false");
      expect(text(row("github"))).toContain("Off: agents don't search it");
      expect(announce()).toBe("GitHub off");
      expect(status()).toBe("Saved");
    });

    it("the web row says what off means (AC-1.6): agents can't search the web", async () => {
      await open({ sources: [bookface(), ...defaults({ web: { enabled: false } })], notices: [] });
      expect(text(row("web"))).toContain("Off: agents can't search the web");
      expect(byLabel(row("web"), "Search Web search")!.getAttribute("aria-checked")).toBe("false");
    });

    it("a failed toggle goes back and says so", async () => {
      await open(migrated(), { researchSourcesSave: () => Promise.resolve({ ok: false, error: "disk full" }) });
      await click(byLabel(row("github"), "Search GitHub"));
      expect(byLabel(row("github"), "Search GitHub")!.getAttribute("aria-checked")).toBe("true");
      expect(status()).toBe("Couldn't save that change: disk full. The list is back to how it was; try again.");
    });
  });

  describe("one save at a time", () => {
    it("while a save is pending every change control is disabled (so a second press can't be lost); when it answers, the second change goes through with the first kept", async () => {
      const pending: ((r: { ok: true }) => void)[] = [];
      await open(migrated(), { researchSourcesSave: () => new Promise((r) => pending.push(r as (r: { ok: true }) => void)) });
      await click(byLabel(row("github"), "Search GitHub"));
      expect(pending).toHaveLength(1);
      const controls = () => [
        byLabel<HTMLButtonElement>(row("hn"), "Search Hacker News")!,
        byLabel<HTMLButtonElement>(row("hn"), "Move Hacker News up")!,
        byLabel<HTMLButtonElement>(row("hn"), "Move Hacker News down")!,
        byLabel<HTMLButtonElement>(row("bookface"), "More for Bookface (YC) search")!,
        q<HTMLButtonElement>(".manta-research-add")!,
      ];
      expect(controls().map((c) => c.disabled)).toEqual([true, true, true, true, true]);
      expect(q('[data-testid="research-list-busy"]')?.getAttribute("aria-busy")).toBe("true");
      await click(byLabel(row("hn"), "Search Hacker News")); // a press on a disabled control does nothing, and nothing pretends it did
      expect(saveCalls()).toHaveLength(1);
      await act(async () => pending[0]({ ok: true }));
      await h!.flush();
      expect(controls().map((c) => c.disabled)).toEqual([false, false, false, false, false]);
      expect(q('[data-testid="research-list-busy"]')?.getAttribute("aria-busy")).not.toBe("true");
      await click(byLabel(row("hn"), "Search Hacker News"));
      await act(async () => pending[1]({ ok: true }));
      await h!.flush();
      expect(saveCalls()).toHaveLength(2);
      const last = saveCalls()[1];
      expect(last.find((x) => x.id === "github")!.enabled).toBe(false);
      expect(last.find((x) => x.id === "hn")!.enabled).toBe(false);
    });

    it("focus comes back to the control that was pressed once the save answers", async () => {
      let resolve!: (r: { ok: true }) => void;
      await open(migrated(), { researchSourcesSave: () => new Promise((r) => (resolve = r as typeof resolve)) });
      const sw = byLabel<HTMLButtonElement>(row("github"), "Search GitHub")!;
      sw.focus();
      await click(sw);
      await act(async () => resolve({ ok: true }));
      await h!.flush();
      expect(document.activeElement).toBe(byLabel(row("github"), "Search GitHub"));
    });
  });

  describe("Test", () => {
    it("runs at once with the query 'test': a running line, then 'Works — N results in X s' and the first title (AC-1.10)", async () => {
      let resolve!: (r: unknown) => void;
      await open(migrated(), { researchSourcesTest: () => new Promise((r) => (resolve = r)) });
      await click(byLabel(row("hn"), "Test Hacker News"));
      expect((api.calls.researchSourcesTest ?? [])[0]).toEqual([{ id: "hn", query: "test" }]);
      const panel = q('[data-testid="source-test"]', row("hn"))!;
      expect(text(panel)).toContain("Searching “test”… this can take up to a minute.");
      await act(async () => resolve({ ok: true, ms: 900, count: 10, first: { title: "npm:zod — 3.25.76, MIT" }, sample: "hidden outside sample" }));
      await h!.flush();
      expect(text(panel)).toContain("Works — 10 results in 0.9 s. First: “npm:zod — 3.25.76, MIT”");
      expect(q('[data-testid="source-sample"]', panel)).toBeNull();
      expect(announce()).toContain("Test worked");
    });

    it("a private source shows at most 200 characters of the sample (AC-1.11)", async () => {
      await open();
      await click(byLabel(row("bookface"), "Test Bookface (YC) search"));
      const sample = q('[data-testid="source-sample"]', row("bookface"))!;
      expect(sample.textContent).toHaveLength(200);
    });

    it("a failure shows the search's own sentence; a missing secret offers Add it in Secrets", async () => {
      await open(
        { sources: [bookface({ missingSecrets: ["YC_TOKEN"] }), ...defaults()], notices: [] },
        { researchSourcesTest: () => Promise.resolve({ ok: false, error: "The source's secret YC_TOKEN is missing" }) },
      );
      await click(byLabel(row("bookface"), "Test Bookface (YC) search"));
      const panel = q('[data-testid="source-test"]', row("bookface"))!;
      expect(text(panel)).toContain("The source's secret YC_TOKEN is missing");
      await click([...panel.querySelectorAll("button")].find((b) => text(b) === "Add it in Secrets"));
      expect(secretsOpened).toEqual(["YC_TOKEN"]);
      expect(announce()).toContain("Test failed");
    });

    it("Run again uses the edited query; Close removes the panel; a thrown error is a failure line, not a stuck spinner", async () => {
      await open(migrated(), { researchSourcesTest: (i: { query: string }) => (i.query === "boom" ? Promise.reject(new Error("socket")) : Promise.resolve({ ok: true, ms: 100, count: 1 })) });
      await click(byLabel(row("arxiv"), "Test arXiv"));
      type(byLabel<HTMLInputElement>(row("arxiv"), "Test query")!, "boom");
      await click([...row("arxiv").querySelectorAll("button")].find((b) => text(b) === "Run again"));
      expect((api.calls.researchSourcesTest ?? []).map((c) => (c[0] as { query: string }).query)).toEqual(["test", "boom"]);
      expect(text(q('[data-testid="source-test"]', row("arxiv")))).toContain("The test couldn't run: the box didn't answer.");
      await click([...row("arxiv").querySelectorAll("button")].find((b) => text(b) === "Close"));
      expect(q('[data-testid="source-test"]', row("arxiv"))).toBeNull();
    });
  });

  describe("missing secret", () => {
    it("a row names the secret (never a value) and links to Secrets with that name (AC-1.9)", async () => {
      await open({ sources: [bookface({ missingSecrets: ["YC_TOKEN"] }), ...defaults()], notices: [] });
      expect(text(row("bookface"))).toContain("Missing secret YC_TOKEN");
      await click([...row("bookface").querySelectorAll("button")].find((b) => text(b) === "Add it in Secrets"));
      expect(secretsOpened).toEqual(["YC_TOKEN"]);
    });
  });

  describe("Add", () => {
    it("adds at the top of the user's sources, sending the whole ordered list; the dialog says so", async () => {
      await open();
      await click(q('.manta-research-add'));
      expect(dialog()!.hasAttribute("open")).toBe(true);
      expect(text(dialog())).toContain("It’s added at the top of your own sources");
      fillUrlSource();
      expect((field("id") as HTMLInputElement).value).toBe("team-wiki");
      await click(q<HTMLButtonElement>('button[type="submit"]', dialog()!));
      const sent = saveCalls();
      expect(sent).toHaveLength(1);
      expect(sent[0].map((s) => s.id)).toEqual(["team-wiki", "bookface", "bookface-posts", ...BUILTIN_IDS]);
      expect(sent[0][0]).toEqual({ id: "team-wiki", enabled: true, name: "Team wiki", description: "Our internal docs.", private: true, url: "https://wiki.example/api?q={query}" });
      expect(dialog()!.hasAttribute("open")).toBe(false);
      expect(status()).toBe("Saved");
    });

    it("a built-in id is refused at the Id field after interaction and nothing is sent (AC-1.13)", async () => {
      await open();
      await click(q('.manta-research-add'));
      fillUrlSource();
      type(field("id"), "packages");
      expect(text(dialog())).toContain("“packages” is a built-in source id. Pick another, e.g. packages-mine.");
      expect(field("id")!.getAttribute("aria-invalid")).toBe("true");
      await click(q<HTMLButtonElement>('button[type="submit"]', dialog()!));
      expect(saveCalls()).toHaveLength(0);
      expect(text(q('[data-testid="source-form-error"]'))).toBe("Not added. Fix the field marked in red.");
      expect(dialog()!.hasAttribute("open")).toBe(true);
    });

    it("an untouched empty form shows no errors until it is submitted; submitting names every field (AC-1.8's hint at the value)", async () => {
      await open();
      await click(q('.manta-research-add'));
      expect(dialog()!.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
      fillUrlSource();
      type(dialog()!.querySelector<HTMLInputElement>('[aria-label="Header 1 name"]'), "Authorization");
      type(dialog()!.querySelector<HTMLInputElement>('[aria-label="Header 1 value"]'), "Bearer npm_8f3kQ2abcdef");
      await click(q<HTMLButtonElement>('button[type="submit"]', dialog()!));
      expect(saveCalls()).toHaveLength(0);
      expect(dialog()!.querySelector('[aria-label="Header 1 value"]')!.getAttribute("aria-invalid")).toBe("true");
      expect(text(dialog())).toContain("Put this value in Secrets and use {secret:NAME} in a header or env value");
    });

    it("the box's own refusal is shown in the footer with what was typed kept", async () => {
      await open(migrated(), { researchSourcesSave: () => Promise.resolve({ ok: false, error: "The source \"team-wiki\" seems to hold a credential. Put this value in Secrets and use {secret:NAME} in a header or env value", id: "team-wiki" }) });
      await click(q('.manta-research-add'));
      fillUrlSource();
      await click(q<HTMLButtonElement>('button[type="submit"]', dialog()!));
      expect(text(q('[data-testid="source-form-error"]'))).toContain("seems to hold a credential");
      expect(dialog()!.hasAttribute("open")).toBe(true);
      expect((field("name") as HTMLInputElement).value).toBe("Team wiki");
      expect(ids()).toEqual(["bookface", "bookface-posts", ...BUILTIN_IDS]);
    });

    it("at 20 of your own, Add source is disabled and the reason is under it (AC-1.12)", async () => {
      await open({ sources: [bookface(), posts(), ...Array.from({ length: 18 }, (_, i) => wiki(i + 1)), ...defaults()], notices: [] });
      const add = q<HTMLButtonElement>('.manta-research-add')!;
      expect(add.disabled).toBe(true);
      expect(text(document.body)).toContain("20 of 20 of your own");
      expect(text(document.body)).toContain("At most 20 sources of your own. Remove one to add another.");
      expect(add.title).toBe("At most 20 sources of your own. Remove one to add another.");
    });

    it("Insert a secret lists the shared secrets' NAMES and puts a reference in the focused value", async () => {
      await open();
      await click(q('.manta-research-add'));
      const select = dialog()!.querySelector<HTMLSelectElement>('select[aria-label="Insert a secret into the focused value"]')!;
      expect([...select.options].map((o) => o.value)).toEqual(["", "YC_TOKEN", "GITHUB_TOKEN"]);
      const value = dialog()!.querySelector<HTMLInputElement>('[aria-label="Variable 1 value"]')!;
      act(() => value.focus());
      act(() => {
        select.value = "GITHUB_TOKEN";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(value.value).toBe("{secret:GITHUB_TOKEN}");
    });

    it("Test in the form runs the unsaved source with the box's channel and says how it went", async () => {
      await open();
      await click(q('.manta-research-add'));
      fillUrlSource();
      await click(q('.manta-source-form-test'));
      const call = (api.calls.researchSourcesTest ?? [])[0][0] as { source: { id: string; url: string }; query: string };
      expect(call.query).toBe("test");
      expect(call.source).toMatchObject({ id: "team-wiki", url: "https://wiki.example/api?q={query}" });
      expect(text(q('[data-testid="source-form-tested"]'))).toContain("Works — 8 results in 1.4 s");
    });

    it("Manage secrets leaves for Secrets; the form's text is kept for when you come back", async () => {
      await open();
      await click(q('.manta-research-add'));
      fillUrlSource();
      await click([...dialog()!.querySelectorAll("button")].find((b) => text(b) === "Manage secrets"));
      expect(secretsOpened).toEqual([undefined]);
      expect(dialog()?.hasAttribute("open") ?? false).toBe(false);
      h!.unmount();
      await open();
      expect(dialog()!.hasAttribute("open")).toBe(true);
      expect((field("name") as HTMLInputElement).value).toBe("Team wiki");
    });
  });

  describe("Edit and Remove", () => {
    async function menu(id: string, item: string) {
      await click(byLabel(row(id), `More for ${row(id).dataset.name}`));
      const entry = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((b) => text(b) === item);
      await click(entry);
    }

    it("only your own sources have a ⋯ menu; built-ins keep an empty slot so the columns line up (AC-1.7)", async () => {
      await open();
      expect(row("bookface").querySelector('[aria-label^="More for"]')).toBeTruthy();
      expect(row("web").querySelector('[aria-label^="More for"]')).toBeNull();
      expect(row("web").querySelector('[data-testid="source-menu-slot"]')).toBeTruthy();
    });

    it("Edit opens on the saved source; the id can't change; unticking Private shows the Outside consequence (AC-1.1b) and saves private:false", async () => {
      await open();
      await menu("bookface", "Edit…");
      expect(dialog()!.hasAttribute("open")).toBe(true);
      expect((field("id") as HTMLInputElement).readOnly).toBe(true);
      expect((field("id") as HTMLInputElement).value).toBe("bookface");
      expect((field("name") as HTMLInputElement).value).toBe("Bookface (YC) search");
      expect((field("cmd") as HTMLTextAreaElement).value).toBe("/home/dev/.yc/bin/yc\nsearch\n{query}");
      expect(q('[data-testid="source-consequence"]', dialog()!)).toBeNull();
      const priv = dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Private"]')!;
      expect(priv.checked).toBe(true);
      await click(priv);
      expect(text(q('[data-testid="source-consequence"]', dialog()!))).toBe("Outside: agents will keep private project details out of everything they send to this source.");
      await click(q<HTMLButtonElement>('button[type="submit"]', dialog()!));
      const sent = saveCalls()[0];
      expect(sent.map((s) => s.id)).toEqual(["bookface", "bookface-posts", ...BUILTIN_IDS]);
      expect(sent[0]).toMatchObject({ id: "bookface", private: false, enabled: true, env: { YC_TOKEN: "{secret:YC_TOKEN}" } });
      expect(text(row("bookface"))).toContain("Outside");
    });

    it("Remove asks first; confirming saves the list without that id and the row goes", async () => {
      await open();
      await menu("bookface-posts", "Remove…");
      const dlg = q<HTMLDialogElement>('dialog[data-testid="remove-dialog"]')!;
      expect(dlg.hasAttribute("open")).toBe(true);
      expect(text(dlg)).toContain("Remove “Bookface posts”?");
      expect(text(dlg)).toContain("the secret it uses stays in Secrets");
      expect(saveCalls()).toHaveLength(0);
      await click([...dlg.querySelectorAll("button")].find((b) => text(b) === "Remove"));
      expect(saveCalls()).toHaveLength(1);
      expect(saveCalls()[0].map((s) => s.id)).toEqual(["bookface", ...BUILTIN_IDS]);
      expect(ids()).toEqual(["bookface", ...BUILTIN_IDS]);
      expect(announce()).toBe("Source removed");
    });

    it("cancelling Remove sends nothing; a failed Remove puts the row back and says why", async () => {
      await open(migrated(), { researchSourcesSave: () => Promise.resolve({ ok: false, error: "disk full" }) });
      await menu("bookface-posts", "Remove…");
      let dlg = q<HTMLDialogElement>('dialog[data-testid="remove-dialog"]')!;
      await click([...dlg.querySelectorAll("button")].find((b) => text(b) === "Cancel"));
      expect(saveCalls()).toHaveLength(0);
      await menu("bookface-posts", "Remove…");
      dlg = q<HTMLDialogElement>('dialog[data-testid="remove-dialog"]')!;
      await click([...dlg.querySelectorAll("button")].find((b) => text(b) === "Remove"));
      expect(ids()).toContain("bookface-posts");
      expect(status()).toBe("Couldn't save the removal: disk full. The list is back to how it was; try again.");
    });
  });
});
