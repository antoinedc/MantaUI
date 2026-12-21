// @vitest-environment jsdom
//
// Ready for you on Home (UI build plan A1.4, A1.2, row 8): Copy, Open, Download or Read marks the row seen only after the action succeeded; a failed Download shows the error and leaves the
// row bold; Dismiss calls the dismissal; a row you acted on leaves after 3 s (at once under reduced motion); the section is gone when nothing is ready.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactRow, ArtifactsReady } from "../../shared/workTypes";
import type { AgentsRead } from "../agents/useAgentsRead";
import { useStore } from "../store";
import { installDialogShim } from "./dialogShim";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { ArtifactPanels } from "./ArtifactPanels";
import { closeArtifactRead } from "./artifactPanelStore";
import { setRoutineReportOpener, type RoutineReportRef } from "./routineReportStore";
import { LEAVE_MS, ReadySection } from "./ReadySection";
import { art } from "./homeFixtures";

const read = (rows: ArtifactRow[], over: Partial<AgentsRead<ArtifactsReady>> = {}): AgentsRead<ArtifactsReady> => ({
  data: { rows, counts: { byProject: {}, total: rows.length } }, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()), ...over,
});

const TEXT = art({ id: "art_text", kind: "text", action: "copy", title: "Notes for testers" });
const LINK = art({ id: "art_link", kind: "link", action: "open", title: "Map mockup", url: "https://example.test/map", createdAt: TEXT.createdAt - 1000 });
const FILE = art({ id: "art_file", kind: "file", action: "download", title: "Templates", createdAt: TEXT.createdAt - 2000 });
const REPORT = art({ id: "art_report", kind: "report", action: "read", title: "Timeouts: round 2", createdAt: TEXT.createdAt - 3000 });

// jsdom has no showModal / close (see Sheet.test.tsx): the panel Read opens needs what the browser does
beforeAll(installDialogShim);

describe("ReadySection", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let writeText: ReturnType<typeof vi.fn>;
  let agentPullFile: ReturnType<typeof vi.fn>;
  let openExternal: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetStore();
    useStore.setState({ appToasts: [] });
    writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    agentPullFile = vi.fn(() => Promise.resolve("/Users/me/Downloads/templates.zip"));
    openExternal = vi.fn(() => Promise.resolve());
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactRead();
    vi.useRealTimers();
  });

  const open = async (ready: AgentsRead<ArtifactsReady>, overrides: Record<string, unknown> = {}) => {
    ({ api } = installMockApi({
      artifactsGet: ({ id }: { id: string }) =>
        Promise.resolve(
          id === "art_text" ? { row: TEXT, body: "What changed: closed after Google’s closing time", context: null, availability: "available" }
            : id === "art_file" ? { row: FILE, body: null, context: null, availability: "available", file: { sessionId: "ses_1", name: "templates.zip", mime: "application/zip", path: "/home/dev/.manta-outbox/ses_1/templates.zip" } }
              : { row: REPORT, body: "About 1 in 10 profile reads stall.", context: null, availability: "available" },
        ),
      artifactsSeen: ({ id }: { id: string }) => Promise.resolve({ ok: true, row: { ...TEXT, id } }),
      artifactsDismiss: ({ id }: { id: string }) => Promise.resolve({ ok: true, row: { ...TEXT, id } }),
      agentPullFile,
      openExternal,
      ...overrides,
    }));
    h = mount(
      <>
        <ReadySection ready={ready} showProject />
        <ArtifactPanels onShowWhere={() => Promise.resolve()} />
      </>,
    );
    await h.flush();
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const row = (id: string) => q(`[data-id="${id}"]`)!;
  const primary = (id: string) => row(id).querySelector<HTMLButtonElement>(".wm-abtn")!;
  const press = (b: HTMLElement) => act(async () => void b.click());
  const settle = async () => {
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  };
  const seenCalls = () => api.calls.artifactsSeen ?? [];

  describe("A1.2 nothing ready", () => {
    it("draws nothing: no section, no heading, no 'nothing yet' line", async () => {
      await open(read([]));
      expect(q("section")).toBeNull();
      expect(q("h2")).toBeNull();
    });
    it("a read that failed is one calm line with Retry", async () => {
      const ready = read([], { error: "boom", data: null });
      await open(ready);
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load what’s ready for you.");
      await press(qa("button").find((b) => b.textContent === "Retry")!);
      expect(ready.reload).toHaveBeenCalledTimes(1);
    });
  });

  describe("a row", () => {
    it("has the kind, the title (bold while unread), who made it on which model, the project pill and a primary of the same width in every row", async () => {
      await open(read([TEXT, LINK, FILE, REPORT]));
      expect(q("h2")!.textContent).toContain("Ready for you");
      expect(qa(".wm-arow")).toHaveLength(4);
      expect(qa(".wm-abtn").map((b) => b.textContent)).toEqual(["Copy", "Open", "Download", "Read"]);
      expect(row("art_text").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(true);
      expect(row("art_text").querySelector(".wm-aproj")!.textContent).toBe("Envie");
      expect(row("art_text").querySelector(".wm-am")!.textContent).toMatch(/^Dev with .* today at /);
      expect(row("art_text").querySelector(".wm-apv")!.textContent).toBe("What changed: …");
      expect(row("art_link").querySelector(".wm-apv")).toBeNull(); // only text shows a preview
    });
    it("7f: an unopened row is a bold title and nothing else: no “New” label, no dot, no band; the project pill sits on the title's line", async () => {
      await open(read([TEXT]));
      const r = row("art_text");
      expect(r.querySelector(".wm-atitle")!.classList.contains("unread")).toBe(true);
      expect(r.textContent).not.toMatch(/\bnew\b/i);
      expect(r.querySelector(".wm-anew, .wm-newdot, [class*='dot'], [class*='band']")).toBeNull();
      const line = r.querySelector(".wm-tline")!;
      expect(line.querySelector(".wm-aproj")).not.toBeNull();
      expect(line.querySelector(".wm-atitle")).not.toBeNull();
    });
    it("the section's heading is its words alone: no “New” tag, and no “New” text anywhere in the section", async () => {
      await open(read([TEXT, LINK]));
      expect(q("h2")!.textContent).toBe("Ready for you");
      expect(q('[data-testid="wm-ready"]')!.textContent).not.toMatch(/\bnew\b/i);
      expect(q(".wm-new")).toBeNull();
    });
    it("the title is the button of its Context panel (there is no separate Context link)", async () => {
      await open(read([TEXT]));
      expect(row("art_text").querySelector(".wm-atitle")!.tagName).toBe("BUTTON");
      expect(qa("button").filter((b) => /^Context$/.test(b.textContent ?? ""))).toHaveLength(0);
    });
  });

  describe("A1.4 the action first, then seen", () => {
    it("Copy: the text goes to the clipboard and the row is marked seen after", async () => {
      await open(read([TEXT]));
      await press(primary("art_text"));
      await settle();
      expect(writeText).toHaveBeenCalledWith("What changed: closed after Google’s closing time");
      expect(seenCalls()).toHaveLength(1);
      expect(seenCalls()[0][0]).toEqual({ id: "art_text" });
      expect(row("art_text").querySelector(".wm-anote")!.textContent).toBe("Copied to the clipboard.");
      expect(row("art_text").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(false);
    });

    it("Copy that fails (no clipboard) says why, marks nothing seen and leaves the row bold", async () => {
      writeText.mockImplementation(() => Promise.reject(new Error("blocked by the browser")));
      await open(read([TEXT]));
      await press(primary("art_text"));
      await settle();
      expect(row("art_text").querySelector('[role="alert"]')!.textContent).toBe("blocked by the browser");
      expect(seenCalls()).toHaveLength(0);
      expect(row("art_text").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(true);
    });

    it("Open: the link is opened and the row marked seen; an expired link opens nothing and marks nothing", async () => {
      await open(read([LINK]));
      await press(primary("art_link"));
      await settle();
      expect(openExternal).toHaveBeenCalledWith("https://example.test/map");
      expect(seenCalls()).toHaveLength(1);
      h!.unmount();
      h = null;
      openExternal.mockClear();
      await open(read([{ ...LINK, expiresAt: 1 }]));
      // A3.3: an expired link has no action to press, only the sentence (the slot stays, so the others line up)
      expect(row("art_link").querySelector("button.wm-abtn")).toBeNull();
      expect(row("art_link").querySelector("span.wm-abtn")).not.toBeNull();
      expect(row("art_link").querySelector(".wm-anote")!.textContent).toBe("This link has expired.");
      expect(openExternal).not.toHaveBeenCalled();
      expect(seenCalls()).toHaveLength(0);
    });

    it("Download: the file is pulled from the outbox path and the row marked seen after it was saved", async () => {
      await open(read([FILE]));
      await press(primary("art_file"));
      await settle();
      // the path is the box's own (artifacts:get), not built here
      expect(agentPullFile).toHaveBeenCalledWith("/home/dev/.manta-outbox/ses_1/templates.zip");
      expect(seenCalls()).toHaveLength(1);
    });

    it("a failed Download shows the error, marks nothing seen and leaves the row bold", async () => {
      agentPullFile.mockImplementation(() => Promise.reject(new Error("disk full")));
      await open(read([FILE]));
      await press(primary("art_file"));
      await settle();
      expect(agentPullFile).toHaveBeenCalledTimes(1);
      expect(row("art_file").querySelector('[role="alert"]')!.textContent).toContain("Couldn’t save the file.");
      expect(seenCalls()).toHaveLength(0);
      expect(row("art_file").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(true);
      expect(row("art_file").hasAttribute("data-unread")).toBe(true);
      // one message, not two: the row's own line, and no error toast on top of it
      expect(useStore.getState().appToasts).toHaveLength(0);
    });

    it("a file the box has no path for is not downloaded, and says so", async () => {
      await open(read([FILE]), { artifactsGet: () => Promise.resolve({ row: FILE, body: null, context: null, availability: "available", file: { sessionId: "s", name: "n", mime: null, path: null } }) });
      await press(primary("art_file"));
      await settle();
      expect(agentPullFile).not.toHaveBeenCalled();
      expect(row("art_file").querySelector('[role="alert"]')!.textContent).toBe("The box didn’t say where this file is.");
    });

    it("a file that has expired is not downloaded", async () => {
      await open(read([FILE]), { artifactsGet: () => Promise.resolve({ row: FILE, body: null, context: null, availability: "expired", file: { sessionId: "s", name: "n", mime: null, path: "/p/n" } }) });
      await press(primary("art_file"));
      await settle();
      expect(agentPullFile).not.toHaveBeenCalled();
      expect(row("art_file").querySelector('[role="alert"]')!.textContent).toBe("This file has expired.");
    });

    it("Read: the report opens in a panel, and the box marks it seen as it hands it over (artifacts:get with markSeen), not with a second call", async () => {
      await open(read([REPORT]));
      await press(primary("art_report"));
      await settle();
      expect(api.calls.artifactsGet.at(-1)![0]).toEqual({ id: "art_report", markSeen: true });
      expect(seenCalls()).toHaveLength(0);
      const panel = document.querySelector("dialog[data-testid='wm-artifact-read']")!;
      expect(panel.textContent).toContain("Timeouts: round 2");
      expect(panel.textContent).toContain("About 1 in 10 profile reads stall.");
      expect(row("art_report").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(false);
    });

    it("a Read that fails shows the error and leaves the row bold", async () => {
      await open(read([REPORT]), { artifactsGet: () => Promise.reject(new Error("Couldn't load artifacts. Try again")) });
      await press(primary("art_report"));
      await settle();
      expect(row("art_report").querySelector('[role="alert"]')!.textContent).toBe("Couldn't load artifacts. Try again");
      expect(row("art_report").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(true);
    });

    describe("a routine's report: its page, not the panel", () => {
      const ROUTINE = art({ id: "art_routine", kind: "report", action: "read", source: "routine", runId: "pulse53", routineId: "rondapuls", title: "Pulse Dec 20: a 3-week-old signup built 2 sites", createdAt: TEXT.createdAt - 4000 });
      let opened: RoutineReportRef[] = [];
      let off: () => void = () => {};
      beforeEach(() => {
        opened = [];
        off = setRoutineReportOpener((r) => opened.push(r));
      });
      afterEach(() => off());

      it("Read opens the run's page (its run and routine), marks the row seen with the box, and opens no panel and reads no body", async () => {
        await open(read([ROUTINE]));
        await press(primary("art_routine"));
        await settle();
        expect(opened).toEqual([{ routineId: "rondapuls", runId: "pulse53" }]);
        expect(seenCalls()).toEqual([[{ id: "art_routine" }]]);
        expect(api.calls.artifactsGet ?? []).toHaveLength(0);
        expect(document.querySelector("dialog[data-testid='wm-artifact-read']")?.hasAttribute("open") ?? false).toBe(false);
        expect(row("art_routine").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(false);
      });

      it("a box that won't mark it seen: the page isn't opened, the reason is shown and the row stays bold", async () => {
        await open(read([ROUTINE]), { artifactsSeen: () => Promise.reject(new Error("no route to the box")) });
        await press(primary("art_routine"));
        await settle();
        expect(opened).toEqual([]);
        expect(row("art_routine").querySelector('[role="alert"]')!.textContent).toBe("no route to the box");
        expect(row("art_routine").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(true);
      });

      it("nothing to open it in: it says so, and marks nothing seen", async () => {
        off();
        await open(read([ROUTINE]));
        await press(primary("art_routine"));
        await settle();
        expect(row("art_routine").querySelector('[role="alert"]')!.textContent).toBe("The report can’t be opened from here.");
        expect(seenCalls()).toHaveLength(0);
      });

      describe("the row leads with the routine's name; its title and Read are one action", () => {
        const NAMED = { ...ROUTINE, routineName: "Weekly disk audit: what Manta should garbage-collect", title: "Disk audit: root 95% full, opencode-v2.db +3 GB/week" };
        const lead = (id: string) => row(id).querySelector<HTMLElement>(".wm-atitle")!;

        it("the routine's name is the title, the report's own title is the second line, and the meta line still says who and when", async () => {
          await open(read([NAMED]));
          expect(lead("art_routine").textContent).toBe("Weekly disk audit: what Manta should garbage-collect");
          expect(row("art_routine").querySelector(".wm-asub")!.textContent).toBe("Disk audit: root 95% full, opencode-v2.db +3 GB/week");
          expect(row("art_routine").querySelector(".wm-am")!.textContent).toMatch(/^Dev with .* today at /);
          expect(row("art_routine").querySelector<HTMLElement>(".wm-adis")!.getAttribute("aria-label")).toBe("Dismiss Weekly disk audit: what Manta should garbage-collect");
        });

        it("pressing the title does what Read does: marks the row seen with the box, opens the run's page, opens no Context and reads no body", async () => {
          await open(read([NAMED]));
          await press(lead("art_routine"));
          await settle();
          expect(opened).toEqual([{ routineId: "rondapuls", runId: "pulse53" }]);
          expect(seenCalls()).toEqual([[{ id: "art_routine" }]]);
          expect(api.calls.artifactsGet ?? []).toHaveLength(0);
          expect(document.querySelector("dialog[data-testid='wm-artifact-context']")?.hasAttribute("open") ?? false).toBe(false);
          expect(lead("art_routine").classList.contains("unread")).toBe(false);
        });

        it("a title press the box won't take says why and leaves the row bold, like Read", async () => {
          await open(read([NAMED]), { artifactsSeen: () => Promise.reject(new Error("no route to the box")) });
          await press(lead("art_routine"));
          await settle();
          expect(opened).toEqual([]);
          expect(row("art_routine").querySelector('[role="alert"]')!.textContent).toBe("no route to the box");
          expect(lead("art_routine").classList.contains("unread")).toBe(true);
        });

        it("a row the box gave no routine name leads with the report's title and has no second line", async () => {
          await open(read([ROUTINE]));
          expect(lead("art_routine").textContent).toBe(ROUTINE.title);
          expect(row("art_routine").querySelector(".wm-asub")).toBeNull();
        });

        it("a report row that names no run (a box before this) keeps its own title, as the button of its Context", async () => {
          await open(read([{ ...NAMED, runId: undefined, routineId: undefined }]));
          expect(lead("art_routine").textContent).toBe(NAMED.title);
          expect(row("art_routine").querySelector(".wm-asub")).toBeNull();
          await press(lead("art_routine"));
          await settle();
          expect(opened).toEqual([]);
          expect(seenCalls()).toHaveLength(0);
        });
      });

      it("a report row that names no run (a box before this) still opens the panel", async () => {
        await open(read([{ ...ROUTINE, runId: undefined, routineId: undefined }]), { artifactsGet: () => Promise.resolve({ row: ROUTINE, body: "Body of the pulse.", context: null, availability: "available" }) });
        await press(primary("art_routine"));
        await settle();
        expect(opened).toEqual([]);
        expect(document.querySelector("dialog[data-testid='wm-artifact-read']")!.textContent).toContain("Body of the pulse.");
      });
    });

    it("if the action worked but the box wouldn't mark it seen, it says so and leaves the row bold", async () => {
      await open(read([TEXT]), { artifactsSeen: () => Promise.reject(new Error("no route to the box")) });
      await press(primary("art_text"));
      await settle();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(row("art_text").querySelector('[role="alert"]')!.textContent).toBe("Copied to the clipboard, but it couldn’t be cleared from Ready: no route to the box");
      expect(row("art_text").querySelector(".wm-atitle")!.classList.contains("unread")).toBe(true);
    });
  });

  describe("Dismiss", () => {
    it("calls the dismissal and the row goes the same way", async () => {
      await open(read([TEXT]));
      await press(row("art_text").querySelector<HTMLElement>(".wm-adis")!);
      await settle();
      expect(api.calls.artifactsDismiss.at(-1)![0]).toEqual({ id: "art_text" });
      expect(writeText).not.toHaveBeenCalled();
      expect(row("art_text").className).toContain("wm-seen");
    });
    it("a refused dismissal says so and the row stays", async () => {
      await open(read([TEXT]), { artifactsDismiss: () => Promise.reject(new Error("no route to the box")) });
      await press(row("art_text").querySelector<HTMLElement>(".wm-adis")!);
      await settle();
      expect(row("art_text").querySelector('[role="alert"]')!.textContent).toBe("no route to the box");
      expect(row("art_text").className).not.toContain("wm-seen");
    });
    it("a row already acted on has no Dismiss, only the slot that keeps the primaries lined up", async () => {
      await open(read([TEXT]));
      await press(primary("art_text"));
      await settle();
      expect(row("art_text").querySelector("button.wm-adis")).toBeNull();
      expect(row("art_text").querySelector("span.wm-adis")).not.toBeNull();
    });
  });

  describe("leaving", () => {
    it("a row acted on stays 3 s, not bold, and then leaves; the others stay", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      await open(read([TEXT, LINK]));
      await press(primary("art_text"));
      await settle();
      expect(qa(".wm-arow")).toHaveLength(2);
      await act(async () => void vi.advanceTimersByTime(LEAVE_MS - 100));
      expect(row("art_text")).not.toBeNull();
      await act(async () => void vi.advanceTimersByTime(200));
      expect(q('[data-id="art_text"]')).toBeNull();
      expect(qa(".wm-arow")).toHaveLength(1);
    });

    it("under reduced motion it leaves at once", async () => {
      const real = window.matchMedia;
      window.matchMedia = ((query: string) => ({ matches: query.includes("prefers-reduced-motion: reduce"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as typeof window.matchMedia;
      try {
        await open(read([TEXT, LINK]));
        await press(primary("art_text"));
        await settle();
        expect(q('[data-id="art_text"]')).toBeNull();
        expect(qa(".wm-arow")).toHaveLength(1);
      } finally {
        window.matchMedia = real;
      }
    });

    it("the section goes when its last row has gone", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      await open(read([TEXT]));
      await press(primary("art_text"));
      await settle();
      await act(async () => void vi.advanceTimersByTime(LEAVE_MS + 100));
      expect(q("section")).toBeNull();
    });
  });
});
