// The "research" demo state (?demo&desktop&state=research[&variant=…]) is how Settings → Research sources is checked in a browser:
// it has to serve every state of the page the box can produce, and a save in it has to behave like a save (the page keeps what it sent).

import { describe, expect, it } from "vitest";
import { DEMO_RESEARCH_VARIANTS, createDemoResearchApi } from "./demoResearch.js";

const ids = async (api: ReturnType<typeof createDemoResearchApi>) => (await api.researchSourcesList()).sources.map((s) => s.id);

describe("demoResearch", () => {
  it("the default is the migrated box: Bookface and its posts first, private, then the eight defaults, with the migration notice", async () => {
    const api = createDemoResearchApi(null);
    const list = await api.researchSourcesList();
    expect(list.sources.slice(0, 2).map((s) => [s.id, s.private, s.addedBy])).toEqual([["bookface", true, "migration"], ["bookface-posts", true, "migration"]]);
    expect(list.sources.slice(2).map((s) => s.id)).toEqual(["web", "github", "packages", "stackoverflow", "hn", "reddit", "arxiv", "x"]);
    expect(list.notices).toContain("Sources moved from the Architect are private; make one public here if you want");
  });

  it("every variant the page knows is served, and an unknown one is the default", async () => {
    expect(DEMO_RESEARCH_VARIANTS).toEqual(["migrated", "renamed", "fresh", "loading", "error", "unsupported", "missing", "weboff", "limit", "savefail"]);
    expect((await ids(createDemoResearchApi("fresh"))).length).toBe(8);
    expect((await ids(createDemoResearchApi("renamed")))[0]).toBe("packages-mine");
    expect((await ids(createDemoResearchApi("limit"))).filter((i) => !["web", "github", "packages", "stackoverflow", "hn", "reddit", "arxiv", "x"].includes(i)).length).toBe(20);
    expect((await createDemoResearchApi("weboff").researchSourcesList()).sources.find((s) => s.id === "web")!.enabled).toBe(false);
    expect((await createDemoResearchApi("missing").researchSourcesList()).sources[0].missingSecrets).toEqual(["YC_TOKEN"]);
    expect((await ids(createDemoResearchApi("nonsense"))).slice(0, 2)).toEqual(["bookface", "bookface-posts"]);
    await expect(createDemoResearchApi("error").researchSourcesList()).rejects.toThrow("Couldn't reach the box");
    await expect(createDemoResearchApi("unsupported").researchSourcesList()).rejects.toThrow(/unknown rpc channel/);
    let settled = false;
    void createDemoResearchApi("loading").researchSourcesList().then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
  });

  it("a save keeps what it was sent (order, switches, a source added or removed) and clears the notices, like the box", async () => {
    const api = createDemoResearchApi(null);
    const before = (await api.researchSourcesList()).sources;
    const next = [before[1], before[0], ...before.slice(2).map((s) => (s.id === "github" ? { ...s, enabled: false } : s))];
    expect(await api.researchSourcesSave({ sources: next.map((s) => ({ id: s.id, enabled: s.enabled })) })).toEqual({ ok: true });
    const after = await api.researchSourcesList();
    expect(after.sources.map((s) => s.id).slice(0, 2)).toEqual(["bookface-posts", "bookface"]);
    expect(after.sources.find((s) => s.id === "github")!.enabled).toBe(false);
    expect(after.notices).toEqual([]);
    const added = { id: "wiki", enabled: true, name: "Wiki", description: "Docs.", private: true, url: "https://w.example/?q={query}" };
    await api.researchSourcesSave({ sources: [added, ...next.map((s) => ({ id: s.id, enabled: s.enabled }))] });
    expect((await ids(api))[0]).toBe("wiki");
    await api.researchSourcesSave({ sources: next.filter((s) => s.id !== "bookface").map((s) => ({ id: s.id, enabled: s.enabled })) });
    expect(await ids(api)).not.toContain("bookface");
  });

  it("the box's refusals: a built-in left out, a built-in id taken by a new source, the 20-source limit, and the savefail variant", async () => {
    const api = createDemoResearchApi(null);
    expect(await api.researchSourcesSave({ sources: [{ id: "bookface", enabled: true }] })).toEqual({ ok: false, error: "Built-in sources can be turned off, not removed", id: "web" });
    const all = (await api.researchSourcesList()).sources.map((s) => ({ id: s.id, enabled: s.enabled }));
    expect(await api.researchSourcesSave({ sources: [{ id: "packages", enabled: true, name: "P", description: "d", url: "https://p.example/?q={query}" }, ...all] })).toMatchObject({ ok: false, id: "packages" });
    expect(await createDemoResearchApi("savefail").researchSourcesSave({ sources: all })).toEqual({ ok: false, error: "the box didn't answer" });
  });

  it("Test answers like a search: works with a first title (a private source adds a long sample), fails with the secret's sentence when it is missing", async () => {
    const api = createDemoResearchApi(null);
    const ok = await api.researchSourcesTest({ id: "bookface", query: "test" });
    expect(ok).toMatchObject({ ok: true, count: 8 });
    expect(ok.ok && ok.sample!.length).toBeGreaterThan(200);
    const outside = await api.researchSourcesTest({ id: "packages", query: "test" });
    expect(outside.ok && outside.sample).toBeUndefined();
    const missing = createDemoResearchApi("missing");
    expect(await missing.researchSourcesTest({ id: "bookface" })).toEqual({ ok: false, error: "The source's secret YC_TOKEN is missing" });
    expect(await api.researchSourcesTest({ id: "ghost" })).toEqual({ ok: false, error: "Unknown source \"ghost\"" });
    expect(await api.researchSourcesTest({ source: { id: "new", enabled: true, name: "N", description: "d", url: "https://n.example/?q={query}" } })).toMatchObject({ ok: true });
  });
});
