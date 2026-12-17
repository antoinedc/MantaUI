// Needs you, answer inline: the renderer's API client against the box's real agents engine and tracker engine (a real request store in a temp
// file), with only the HTTP hop replaced — a `fetch` that hands each /rpc/<channel> to the engine method rpc.mjs maps that channel to.
// What the renderer's types and words expect (docs/superpowers/specs/2026-12-14-needs-you-answer-inline.md §5) is checked on what the box really sends.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The box's side is plain .mjs (no types): this test is the one place the two halves meet.
// @ts-expect-error — untyped module
import { createAgentsEngine } from "../../server/agents.mjs";
// @ts-expect-error — untyped module
import { createRequestStore } from "../../server/requests/store.mjs";
// @ts-expect-error — untyped module
import { createTrackerEngine } from "../../server/tracker/engine.mjs";
// @ts-expect-error — untyped module
import { agentProjectEngineDeps, makeAgentProjectFixture, projectRegistry, RONDA } from "../../server/fixtures/agentProjectFixture.mjs";
import { httpApi } from "./httpApi.js";
import type { NeedsYouItemWait } from "../../shared/types";
import { isAnswerableWait, itemEventWords, itemWaitAnswered, itemWaitDismissed, itemWaitNext, itemWaitQuestion, itemWaitSettled } from "../agents/trackerView";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const you = { kind: "you", id: "user", project: RONDA };

// The channel → engine method map of src/server/rpc.mjs (asserted there, in rpc.test.mjs): `agents:<channel>` calls the engine with its one argument.
type Engine = Record<string, (input?: unknown) => Promise<unknown>>;
const CHANNELS: Record<string, string> = {
  "agents:needs-you": "needsYou",
  "agents:item-wait-answer": "itemWaitAnswer",
  "agents:item-wait-dismiss": "itemWaitDismiss",
  "agents:tracker-item": "trackerItem",
};

type Launch = { prompt: string; ids: { jobId: string }; label: { id: string }; round: number; tracker: unknown };
type World = { clock: { now: number }; tracker: any; store: any; launches: Launch[]; posts: Array<{ text: string }>; engine: Engine; cleanup: () => Promise<void>; file: (title: string, project?: string | null) => Promise<string>; ask: (id: string, ask: object) => Promise<void> };

async function boot({ team = [{ slug: "dev", duties: ["handle L1"] }] }: { team?: Array<{ slug: string; duties: string[] }> } = {}): Promise<World> {
  const base = await mkdtemp(join(tmpdir(), "needs-you-wire-"));
  const { templatesDir, folders, dirSlug } = await makeAgentProjectFixture(base, { scout: true });
  const world = {
    projects: new Map([[RONDA, { slug: RONDA, canonicalId: "github.com/acme/ronda", displayName: "Ronda", paths: [folders[RONDA]] }]]),
    dirSlug, messages: {}, sessions: {},
  };
  const clock = { now: T0 };
  const launches: Launch[] = [];
  const posts: Array<{ text: string }> = [];
  const store = createRequestStore({ path: join(base, "state.sqlite"), now: () => clock.now });
  let tracker: any;
  const baseDeps = agentProjectEngineDeps(world);
  const engine = createAgentsEngine({
    ...baseDeps, root: join(base, "agents"), home: join(base, "home"), templatesDir,
    delegate: { loadRecords: async () => [], loadRecordsStrict: async () => [] },
    postPrompt: async () => {},
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 1 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: projectRegistry(world), jobSessionState: async () => "none",
    configGet: async () => ({}), autonomyPolicy: async () => ({}), listApprovedModels: async () => [],
    isUserAuthored: async () => true, syncState: { refreshNow: async () => {} },
    trackerFleetView: (o: unknown) => tracker.fleetView(o),
    trackerWaitAnswer: (i: unknown) => tracker.answerWait(i),
    trackerWaitDismiss: (i: unknown) => tracker.dismissWait(i),
    trackerItemDetail: (id: string) => tracker.itemDetail(id),
  });
  await engine.init();
  tracker = createTrackerEngine({
    requestStore: store, now: () => clock.now, autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
    setup: async () => ({ labels: [{ name: "L1", handlers: ["dev"], next: [], oneAtATime: false }, { name: "L5", handlers: ["manta"], next: [], oneAtATime: false }], rules: [] }),
    capabilities: async () => team, hasSeat: async () => true,
    // a label only Manta handles asks the user first; an answer to it is posted to Manta (recorded here)
    mantaDecision: async () => "ask", folderOf: async () => "/work", postToManta: async (p: { text: string }) => (posts.push(p), { ok: true }),
    ensureTrackerSession: async (_p: unknown, existing: unknown) => existing ?? "ses_tracker", launch: async (spec: Launch) => (launches.push(spec), { ok: true }), jobById: async () => null,
    ask: async () => ({ ok: false, code: "budget" }),
    projectChoices: () => engine.trackerHost.projectChoices(),
  });
  return {
    clock, tracker, store, launches, posts, engine,
    file: async (title, project = RONDA) => (await tracker.file({ ...you, project }, { title, why: `why: ${title}` })).item.id,
    ask: async (id, ask) => { await tracker.set(you, { item: id, ask }); },
    cleanup: async () => { tracker.stop(); store.close(); await rm(base, { recursive: true, force: true }); },
  };
}

let w: World;
beforeEach(async () => {
  const store: Record<string, string> = {};
  vi.stubGlobal("localStorage", { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => void (store[k] = v), removeItem: (k: string) => void delete store[k] });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: "visible" });
  const location = { protocol: "https:", hostname: "example.com", origin: "https://example.com" };
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), location });
  vi.stubGlobal("location", location);
  w = await boot();
  // the HTTP hop: what the client POSTs to /rpc/<channel> is handed to the engine, and the engine's answer travels back as JSON like on the wire
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const channel = decodeURIComponent(new URL(url).pathname.replace(/^\/rpc\//, ""));
    const method = CHANNELS[channel];
    if (!method) return new Response(JSON.stringify({ error: `unknown rpc channel: ${channel}` }), { status: 500 });
    const input = (JSON.parse(init.body) as { args: unknown[] }).args[0];
    return new Response(JSON.stringify({ result: await w.engine[method](input) }), { status: 200 });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await w.cleanup();
});

const waitOf = async (itemId: string): Promise<NeedsYouItemWait> => {
  const needs = await httpApi.agentsNeedsYou();
  const found = needs.itemWaits?.find((x) => x.itemId === itemId);
  if (!found) throw new Error(`no question listed for ${itemId}`);
  return found;
};

describe("Needs you: the renderer's client against the box's real engines", () => {
  it("a question with options and a recommendation is listed in the shape the card reads, and a choice settles it", async () => {
    const id = await w.file("Export reports as CSV");
    await w.ask(id, { reason: "scope", text: "Which part should it cover?", options: ["Only the reports page", "Every table"], recommended: "Only the reports page" });
    const wait = await waitOf(id);
    expect(isAnswerableWait(wait)).toBe(true);
    expect([wait.waitId, typeof wait.holdSeq, wait.question, wait.options, wait.recommended, wait.choiceOnly, wait.refreshes, wait.surfacedAt]).toEqual([id, "number", "Which part should it cover?", ["Only the reports page", "Every table"], "Only the reports page", undefined, 0, T0]);
    expect(wait.next).toEqual({ kind: "sorter" });
    expect(itemWaitQuestion(wait)).toBe("Which part should it cover?");
    expect(itemWaitNext(wait).answer).toBe("Manta picks the next step with your answer.");
    // "Go with the recommendation" is a choice: the recommended option as listed
    expect(await httpApi.agentsItemWaitAnswer({ waitId: wait.waitId as string, holdSeq: wait.holdSeq as number, choice: wait.recommended })).toEqual({ ok: true, route: "sorter" });
    expect((await httpApi.agentsNeedsYou()).itemWaits ?? []).toEqual([]);
  });

  it("a typed answer settles a question with no options", async () => {
    const id = await w.file("Which release?");
    await w.ask(id, { reason: "priority", text: "How urgent is this?" });
    const wait = await waitOf(id);
    expect(wait.options).toBeUndefined();
    expect(await httpApi.agentsItemWaitAnswer({ waitId: wait.waitId as string, holdSeq: wait.holdSeq as number, answer: "Before Friday" })).toEqual({ ok: true, route: "sorter" });
    const view = await httpApi.agentsTrackerItem({ itemId: id });
    if (!view.ok) throw new Error(view.error);
    expect(view.item.question).toBeNull();
    const answered = view.item.events.find((e) => e.kind === "answered");
    expect([answered?.who, answered?.by, answered?.answer]).toEqual(["you", "you", "Before Friday"]);
    expect(itemEventWords(answered!)).toBe("You answered: “Before Friday”");
  });

  it("a dismissal settles the question and the history says so", async () => {
    const id = await w.file("Rename the tab");
    await w.ask(id, { reason: "priority", text: "How urgent is this?" });
    const wait = await waitOf(id);
    expect(await httpApi.agentsItemWaitDismiss({ waitId: wait.waitId as string, holdSeq: wait.holdSeq as number })).toEqual({ ok: true, route: "sorter" });
    const view = await httpApi.agentsTrackerItem({ itemId: id });
    if (!view.ok) throw new Error(view.error);
    const answered = view.item.events.find((e) => e.kind === "answered")!;
    expect([answered.by, answered.dismissed, answered.answer]).toEqual(["you", true, undefined]);
    expect(itemEventWords(answered)).toBe("You dismissed the question.");
  });

  it("a hold that moved on is refused STALE with a sentence the card shows after 'Already settled:'", async () => {
    const id = await w.file("Which part?");
    await w.ask(id, { reason: "scope", text: "Which part should it cover?" });
    const wait = await waitOf(id);
    const first = await httpApi.agentsItemWaitAnswer({ waitId: wait.waitId as string, holdSeq: wait.holdSeq as number, answer: "The API" });
    expect(first.ok).toBe(true);
    const second = await httpApi.agentsItemWaitAnswer({ waitId: wait.waitId as string, holdSeq: wait.holdSeq as number, answer: "The UI" });
    expect(second).toEqual({ ok: false, code: "STALE", error: "It was answered on another device" });
    expect(itemWaitSettled((second as { error: string }).error)).toBe("Already settled: it was answered on another device.");
    // refusals that are not STALE carry a sentence too
    expect(await httpApi.agentsItemWaitAnswer({ waitId: "itm_nope", holdSeq: 1, answer: "x" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await httpApi.agentsItemWaitAnswer({ waitId: wait.waitId as string, holdSeq: wait.holdSeq as number })).toMatchObject({ ok: false, code: "INVALID" });
  });

  it("an item with no project lists the projects with their slugs as the values to send, and the chosen one places it", async () => {
    const id = await w.file("Loose end", null);
    w.clock.now += DAY + 1;
    await w.tracker.tick();
    const wait = await waitOf(id);
    expect([wait.reason, wait.question, wait.choiceOnly, wait.options, wait.optionValues, wait.next]).toEqual(["no-project", "", true, ["Ronda"], [RONDA], { kind: "apply" }]);
    expect(itemWaitQuestion(wait)).toBe("Which project is this for?");
    // View item of the same item: the box leaves the screen-worded question out ("" is an open question, null is none); an item with no project has no number
    const view = await httpApi.agentsTrackerItem({ itemId: id });
    if (!view.ok) throw new Error(view.error);
    expect([view.item.question, view.item.number, view.item.project, view.item.projectName]).toEqual(["", null, null, ""]);
    expect(await httpApi.agentsItemWaitAnswer({ waitId: wait.waitId as string, holdSeq: wait.holdSeq as number, choice: RONDA })).toEqual({ ok: true, route: "apply" });
  });

  it("View item: the names, the events oldest first, and who settled the question", async () => {
    const id = await w.file("Goes round");
    await w.ask(id, { reason: "scope", text: "Which part should it cover?" });
    let view = await httpApi.agentsTrackerItem({ itemId: id });
    if (!view.ok) throw new Error(view.error);
    expect([view.item.id, view.item.number, view.item.project, view.item.projectName, view.item.title, view.item.state, view.item.question]).toEqual([id, 1, RONDA, "Ronda", "Goes round", "open", "Which part should it cover?"]);
    expect(view.item.events.map((e) => e.seq)).toEqual([...view.item.events.map((e) => e.seq)].sort((a, b) => a - b));
    expect(view.item.events.map((e) => e.kind)).toEqual(["created", "held"]);
    expect(view.item.events[1].note).toBe("Which part should it cover?");
    // the item is closed: the question lapses on the box's facts, and the history says who settled it
    await w.tracker.set(you, { item: id, state: "done" });
    view = await httpApi.agentsTrackerItem({ itemId: id });
    if (!view.ok) throw new Error(view.error);
    const lapsed = view.item.events.find((e) => e.kind === "answered")!;
    expect([lapsed.who, lapsed.by]).toEqual(["box", "facts"]);
    expect(itemEventWords(lapsed)).toMatch(/^The question was settled on its own: /);
    expect(await httpApi.agentsTrackerItem({ itemId: "itm_gone" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  // The two lines of a card ("If you answer" / "If you dismiss") and the row left after a press are said before the press, so each must be what the box then does.
  // Per route, on the real engines: the wire's `next` gives the lines, the press is made, and what the box did is read back from its own store.
  describe("what a card says an answer and a dismissal lead to is what the box does, per route", () => {
    const pressed = async (id: string, press: "answer" | "dismiss", answer = "Only the API") => {
      const wait = await waitOf(id);
      const base = { waitId: wait.waitId as string, holdSeq: wait.holdSeq as number };
      const r = press === "dismiss" ? await httpApi.agentsItemWaitDismiss(base) : await httpApi.agentsItemWaitAnswer({ ...base, answer });
      expect(r).toEqual({ ok: true, route: wait.next?.kind });
      return wait;
    };
    const dueAt = (id: string) => w.store.trackerHandle().get("SELECT sort_due_at AS d FROM item WHERE id=?", id).d as number | null;
    const hold = (id: string) => w.tracker.item(id).held;
    /** An item with a task queued for its step and a question a chaser asked. */
    const queued = async (title: string) => {
      const id = await w.file(title);
      await w.tracker.label(you, { item: id, add: ["L1"], note: "n" });
      await w.tracker.set({ kind: "chaser", id: "x" }, { item: id, ask: { reason: "scope", text: "Which part?" } });
      return id;
    };
    /** An item whose handler (Dev) asked a question and whose task then ended: its step is still open with nothing running. */
    const handlerAsked = async (title: string) => {
      const id = await w.file(title);
      await w.tracker.label(you, { item: id, add: ["L1"], note: "n" });
      await w.tracker.dispatchDue();
      const spec = w.launches.at(-1)!;
      const dev = { kind: "duty", project: RONDA, itemId: id, labelId: spec.label.id, round: spec.round, id: "dev", jobId: spec.ids.jobId, filerKind: "agent", filerId: "dev", capKey: "root" };
      await w.tracker.set(dev, { item: id, ask: { reason: "scope", text: "Which part?" } });
      await w.tracker.jobEnded({ id: spec.ids.jobId, status: "stopped", tracker: spec.tracker });
      return id;
    };

    it("resume, a task is queued: an answer starts it with the answer; a dismissal starts it without", async () => {
      const [a, d] = [await queued("Answered"), await queued("Dismissed")];
      const wa = await pressed(a, "answer");
      expect(wa.next).toEqual({ kind: "resume", agentName: "Dev", how: "launch" });
      expect(itemWaitNext(wa).answer).toBe("Dev picks this up again with your answer.");
      await w.tracker.dispatchDue();
      expect(w.launches.map((l) => /“Which part\?” → “Only the API”/.test(l.prompt))).toEqual([true]);
      const wd = await pressed(d, "dismiss");
      expect(itemWaitNext(wd).dismiss).toBe("Dev’s step continues without this question.");
      await w.tracker.dispatchDue();
      expect(w.launches).toHaveLength(2);
      expect(w.launches[1].prompt).not.toContain("→");
      expect([hold(a), hold(d)]).toEqual([null, null]);
    });

    it("resume, the handler that asked: an answer adds a new round for it; a dismissal adds none and the item goes to the sorter", async () => {
      const [a, d] = [await handlerAsked("Answered"), await handlerAsked("Dismissed")];
      const before = w.launches.length;
      const wa = await pressed(a, "answer");
      expect(wa.next).toEqual({ kind: "resume", agentName: "Dev", how: "round" });
      expect(itemWaitNext(wa).answer).toBe("Dev picks this up again with your answer.");
      expect(w.tracker.dispatchRows(a).map((r: { round: number; state: string }) => [r.round, r.state])).toEqual([[1, "ended"], [2, "waiting"]]);
      await w.tracker.dispatchDue();
      expect(w.launches).toHaveLength(before + 1);
      expect(w.launches.at(-1)!.round).toBe(2);
      expect(w.launches.at(-1)!.prompt).toMatch(/“Which part\?” → “Only the API”/);
      w.store.trackerHandle().run("UPDATE item SET sort_due_at=NULL WHERE id=?", d);
      const wd = await pressed(d, "dismiss");
      expect(itemWaitNext(wd).dismiss).toBe("Dev doesn’t pick it up again. Manta picks the next step without asking this again.");
      expect(w.tracker.dispatchRows(d).map((r: { round: number; state: string }) => [r.round, r.state])).toEqual([[1, "ended"]]);
      await w.tracker.dispatchDue();
      expect(w.launches).toHaveLength(before + 1);
      expect(dueAt(d)).toBe(T0);
      expect(hold(d)).toBeNull();
    });

    it("manta-step: an answer asks Manta again with it and leaves the step open; a dismissal closes the step without acting", async () => {
      const make = async (title: string) => {
        const id = await w.file(title);
        await w.tracker.label(you, { item: id, add: ["L5"], note: "ready" });
        return id;
      };
      const [a, d] = [await make("Answered"), await make("Dismissed")];
      const wa = await pressed(a, "answer", "Yes, merge it");
      expect(wa.next).toEqual({ kind: "manta-step", step: "L5" });
      expect(itemWaitNext(wa).answer).toBe("Manta acts on your answer for “L5”.");
      await w.tracker.dispatchDue();
      expect(w.posts).toHaveLength(1);
      expect(w.posts[0].text).toMatch(/answered: “Yes, merge it”/);
      expect(w.tracker.item(a).labels.map((l: { name: string }) => l.name)).toEqual(["L5"]);
      const wd = await pressed(d, "dismiss");
      expect(itemWaitNext(wd).dismiss).toBe("“L5” is closed without acting.");
      await w.tracker.dispatchDue();
      expect(w.posts).toHaveLength(1);
      expect(w.tracker.item(d).labels).toEqual([]);
      expect(hold(d)).toBeNull();
    });

    it("sorter: an answer is posted to the project's lead chat, which carries it out, and leaves the sorter alone; a dismissal makes the item due for the sorter at once", async () => {
      const make = async (title: string) => {
        const id = await w.file(title);
        await w.ask(id, { reason: "priority", text: "How urgent is this?" });
        w.store.trackerHandle().run("UPDATE item SET sort_due_at=NULL WHERE id=?", id);
        return id;
      };
      const [a, d] = [await make("Answered"), await make("Dismissed")];
      const wa = await pressed(a, "answer");
      const wd = await pressed(d, "dismiss");
      expect([wa.next, wd.next]).toEqual([{ kind: "sorter" }, { kind: "sorter" }]);
      expect([itemWaitNext(wa).answer, itemWaitNext(wd).dismiss]).toEqual(["Manta picks the next step with your answer.", "Manta picks the next step without asking this again."]);
      expect([dueAt(a), dueAt(d), hold(a), hold(d)]).toEqual([null, T0, null, null]);
      expect(w.posts).toHaveLength(1);
      expect(w.posts[0].text).toContain("How urgent is this?");
    });

    it("no project: an answer places the item in the project; a dismissal drops it", async () => {
      const [a, d] = [await w.file("Answered", null), await w.file("Dismissed", null)];
      w.clock.now += DAY + 1;
      await w.tracker.tick();
      const wa = await waitOf(a);
      expect(wa.next).toEqual({ kind: "apply" });
      expect(itemWaitNext(wa).answer).toBe("The item moves to the project you choose, right away.");
      expect(await httpApi.agentsItemWaitAnswer({ waitId: wa.waitId as string, holdSeq: wa.holdSeq as number, choice: RONDA })).toEqual({ ok: true, route: "apply" });
      expect(w.tracker.item(a).project).toBe(RONDA);
      const wd = await waitOf(d);
      expect(itemWaitNext(wd).dismiss).toBe("The item is dropped.");
      expect(await httpApi.agentsItemWaitDismiss({ waitId: wd.waitId as string, holdSeq: wd.holdSeq as number })).toEqual({ ok: true, route: "apply" });
      expect(w.tracker.item(d).state).toBe("dropped");
    });

    it("duty conflict: an answer makes the chosen agent do it from now on; a dismissal leaves it with Manta", async () => {
      await w.cleanup();
      w = await boot({ team: [{ slug: "dev", duties: ["handle L1", "sort", "chase"] }, { slug: "scout", duties: ["sort", "chase"] }] });
      await w.file("Something");
      w.clock.now += DAY + 1;
      const waits = (await httpApi.agentsNeedsYou()).itemWaits ?? [];
      const sort = waits.find((x) => x.waitId === `duty:${RONDA}:sort`)!;
      const chase = waits.find((x) => x.waitId === `duty:${RONDA}:chase`)!;
      const dutyOf = (kind: string) => w.store.trackerHandle().get("SELECT agent_slug AS a FROM duty WHERE project_slug=? AND duty=? AND label_id IS NULL", RONDA, kind)?.a;
      expect(itemWaitNext(sort).answer).toBe("The agent you choose sorts them from now on.");
      expect(sort.optionValues).toEqual(["dev", "scout", "manta"]);
      expect(await httpApi.agentsItemWaitAnswer({ waitId: sort.waitId as string, holdSeq: sort.holdSeq as number, choice: "scout" })).toEqual({ ok: true, route: "apply" });
      expect(dutyOf("sort")).toBe("scout");
      expect(itemWaitNext(chase).dismiss).toBe("Manta keeps doing it.");
      expect(await httpApi.agentsItemWaitDismiss({ waitId: chase.waitId as string, holdSeq: chase.holdSeq as number })).toEqual({ ok: true, route: "apply" });
      expect(dutyOf("chase")).toBeUndefined();
      expect(((await httpApi.agentsNeedsYou()).itemWaits ?? []).some((x) => x.waitId === chase.waitId)).toBe(false);
    });

    it("the rows left after a press say the same thing the lines did", async () => {
      const id = await handlerAsked("Dismissed");
      const wait = await waitOf(id);
      expect(itemWaitDismissed(wait)).toBe("Dismissed. Dev doesn’t pick it up again. Manta picks the next step without asking this again.");
      expect(itemWaitAnswered(wait, "Only the API")).toBe("Answer sent: “Only the API”. Dev picks this up again with your answer.");
    });
  });
});
