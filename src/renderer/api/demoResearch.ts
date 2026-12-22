// The "research" demo fixture state (?demo&desktop&state=research[&variant=<name>]): Settings → Research sources (docs/screens/research/sources.html)
// answered by a small in-memory box, so every state of the page the box can produce is reachable by URL and a save behaves like a save (the
// list keeps what it was sent). Served only in that state, so no other baseline moves. The variants are the mockup's states:
//   migrated (default) · renamed · fresh · loading · error · unsupported · missing · weboff · limit · savefail

import type { ResearchSource, ResearchSourceInput, ResearchSourcesList, ResearchSourcesSaveResult, ResearchSourcesTestResult } from "../../shared/types.js";

export const DEMO_RESEARCH_VARIANTS = ["migrated", "renamed", "fresh", "loading", "error", "unsupported", "missing", "weboff", "limit", "savefail"] as const;
export type DemoResearchVariant = (typeof DEMO_RESEARCH_VARIANTS)[number];

const BUILTIN_IDS = ["web", "github", "packages", "stackoverflow", "hn", "reddit", "arxiv", "x"];
const BUILTIN: Record<string, { name: string; description: string }> = {
  web: { name: "Web search", description: "Anything; discovery; official docs with site:" },
  github: { name: "GitHub", description: "Libraries in use: stars, last push, licence, description" },
  packages: { name: "Packages (deps.dev)", description: "Versions, publish dates, licences, deprecation and advisories for npm, PyPI, Go, Maven, Cargo, NuGet and RubyGems" },
  stackoverflow: { name: "Stack Overflow", description: "How others solved a concrete error or pattern: accepted answers, scores, dates" },
  hn: { name: "Hacker News", description: "Practitioner discussion, launches, opinions on tools" },
  reddit: { name: "Reddit", description: "Practitioner experience (searched through a third party, Brave Search; needs a key)" },
  arxiv: { name: "arXiv", description: "Research papers" },
  x: { name: "X", description: "Announcements, practitioner threads (searched through a third party, Brave Search; needs a key)" },
};
const MOVED = "Sources moved from the Architect are private; make one public here if you want";
const SAMPLE = "[1] How we priced our seed round (and what we’d change) — 2026-10-02 · 41 replies\nWe raised on a post-money SAFE at a cap we picked from three comparable rounds in our batch. In hindsight the cap was too low, and the second tranche came at a very different price than the first one did, which changed how we hired.";

const builtin = (id: string, enabled = true): ResearchSource => ({ id, builtin: true, enabled, private: false, name: BUILTIN[id].name, description: BUILTIN[id].description, kind: "builtin", secretRefs: [], missingSecrets: [], addedBy: "builtin" });
const command = (id: string, name: string, description: string, args: string[], over: Partial<ResearchSource> = {}): ResearchSource => ({
  id, builtin: false, enabled: true, private: true, name, description, kind: "command", command: ["/home/dev/.yc/bin/yc", ...args, "{query}"], env: { YC_TOKEN: "{secret:YC_TOKEN}" }, secretRefs: ["YC_TOKEN"], missingSecrets: [], addedBy: "migration", ...over,
});
const url = (id: string, name: string, description: string, address: string, secret: string, over: Partial<ResearchSource> = {}): ResearchSource => ({
  id, builtin: false, enabled: true, private: true, name, description, kind: "url", url: address, headers: { Authorization: `Bearer {secret:${secret}}` }, secretRefs: [secret], missingSecrets: [], addedBy: "migration", ...over,
});
const bookface = (over: Partial<ResearchSource> = {}) => command("bookface", "Bookface (YC) search", "YC’s private founder forum: companies, founders and advice threads. Good for fundraising, hiring and pricing questions.", ["search"], over);
const posts = (over: Partial<ResearchSource> = {}) => command("bookface-posts", "Bookface posts", "Full Bookface posts by keyword, when a search result needs its whole thread.", ["posts"], over);
const defaults = (off: string[] = []) => BUILTIN_IDS.map((id) => builtin(id, !off.includes(id)));

function fixture(variant: DemoResearchVariant): ResearchSourcesList {
  switch (variant) {
    case "renamed":
      return {
        sources: [
          url("packages-mine", "Our package registry", "Internal packages published by the team, with owners and versions.", "https://registry.acme-internal.dev/-/search?text={query}", "REGISTRY_TOKEN"),
          bookface(),
          url("stackoverflow-mine", "Stack Overflow for Teams", "Our team’s private Q&A: internal how-tos and past incidents.", "https://api.stackoverflowteams.com/2.3/search?intitle={query}&team=acme", "SO_TEAMS_KEY"),
          ...defaults(),
        ],
        notices: [
          "Renamed because a built-in source took the id: packages → packages-mine, stackoverflow → stackoverflow-mine",
          "Skipped a source: source \"yc-jobs\": {query} must appear exactly once in the url",
          MOVED,
        ],
      };
    case "fresh":
      return { sources: defaults(), notices: [] };
    case "missing":
      return { sources: [bookface({ missingSecrets: ["YC_TOKEN"] }), posts({ missingSecrets: ["YC_TOKEN"] }), ...defaults()], notices: [] };
    case "weboff":
      return { sources: [bookface(), posts(), ...defaults(["web"])], notices: [] };
    case "limit":
      return {
        sources: [bookface(), posts(), ...Array.from({ length: 18 }, (_, i) => url(`wiki-${i + 1}`, `Team wiki ${i + 1}`, "Internal docs.", "https://wiki.example/api?q={query}", "WIKI_TOKEN", { addedBy: "user", headers: {}, secretRefs: [] })), ...defaults()],
        notices: [],
      };
    default:
      return { sources: [bookface(), posts(), ...defaults()], notices: [MOVED] };
  }
}

const delay = <T>(v: T, ms = 400): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));

const refsOf = (input: ResearchSourceInput): string[] => [...new Set([...Object.values(input.env ?? {}), ...Object.values(input.headers ?? {})].flatMap((v) => [...v.matchAll(/\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}/g)].map((m) => m[1])))];

/** The three `research:sources-*` methods of the demo box. `variant` is the page's state (an unknown name is the default). */
export function createDemoResearchApi(variant: string | null | undefined) {
  const v: DemoResearchVariant = (DEMO_RESEARCH_VARIANTS as readonly string[]).includes(variant ?? "") ? (variant as DemoResearchVariant) : "migrated";
  let state = fixture(v);

  return {
    researchSourcesList(): Promise<ResearchSourcesList> {
      if (v === "loading") return new Promise(() => {});
      if (v === "error") return Promise.reject(new Error("Couldn't reach the box. Check that it's running, then try again."));
      if (v === "unsupported") return Promise.reject(new Error("unknown rpc channel: research:sources-list"));
      return Promise.resolve({ sources: state.sources.map((s) => ({ ...s })), notices: [...state.notices] });
    },

    async researchSourcesSave({ sources }: { sources: ResearchSourceInput[] }): Promise<ResearchSourcesSaveResult> {
      if (v === "savefail") return delay({ ok: false as const, error: "the box didn't answer" }, 250);
      const isBuiltinRow = (r: ResearchSourceInput) => BUILTIN_IDS.includes(r.id) && r.command === undefined && r.url === undefined;
      for (const id of BUILTIN_IDS) if (!sources.some((r) => r.id === id && isBuiltinRow(r))) return { ok: false, error: "Built-in sources can be turned off, not removed", id };
      const mine = sources.filter((r) => !isBuiltinRow(r));
      for (const r of mine) if (BUILTIN_IDS.includes(r.id)) return { ok: false, error: `source "${r.id}": "${r.id}" is a built-in source id`, id: r.id };
      if (mine.length > 20) return { ok: false, error: "At most 20 sources of your own" };
      const before = new Map(state.sources.map((s) => [s.id, s]));
      state = {
        notices: [],
        sources: sources.map((r): ResearchSource => {
          if (isBuiltinRow(r)) return builtin(r.id, r.enabled);
          const refs = refsOf(r);
          return {
            id: r.id,
            builtin: false,
            enabled: r.enabled,
            private: r.private !== false,
            name: r.name ?? r.id,
            description: r.description ?? "",
            kind: r.command ? "command" : "url",
            ...(r.command ? { command: r.command } : {}),
            ...(r.url ? { url: r.url } : {}),
            ...(r.env ? { env: r.env } : {}),
            ...(r.headers ? { headers: r.headers } : {}),
            secretRefs: refs,
            missingSecrets: v === "missing" ? refs : [],
            addedBy: before.get(r.id)?.addedBy ?? "user",
          };
        }),
      };
      return delay({ ok: true as const }, 200);
    },

    async researchSourcesTest(input: { id?: string; source?: ResearchSourceInput; query?: string }): Promise<ResearchSourcesTestResult> {
      const found = input.source ?? state.sources.find((s) => s.id === input.id);
      if (!found) return { ok: false, error: `Unknown source "${String(input.id ?? "").slice(0, 40)}"` };
      const missing = ("missingSecrets" in found ? found.missingSecrets : []) as string[];
      if (missing.length > 0) return delay({ ok: false as const, error: `The source's secret ${missing[0]} is missing` });
      const isPrivate = "builtin" in found ? !found.builtin && found.private : found.private !== false;
      const outside = "builtin" in found && found.builtin;
      return delay(
        outside
          ? ({ ok: true as const, ms: 900, count: 10, first: { title: "npm:zod — 3.25.76, MIT, no advisories" } })
          : ({ ok: true as const, ms: 1400, count: 8, first: { title: "How we priced our seed round (and what we’d change)" }, ...(isPrivate ? { sample: SAMPLE } : {}) }),
        1200,
      );
    },
  };
}
