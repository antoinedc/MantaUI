// The pure side of Settings → Research sources (spec docs/superpowers/specs/2026-11-28-research-layer.md US1; decisions.md §3-§13):
// what goes back to `research:sources-save`, reordering, the words of a row, a test's answer, and the Add / Edit form's checks.

import { describe, expect, it } from "vitest";
import type { ResearchSource } from "../../shared/types";
import {
  SOURCES_LIMIT,
  draftFromSource,
  draftToInput,
  emptyDraft,
  insertSecret,
  moveSource,
  moveAnnouncement,
  offReason,
  metaLine,
  saveFailure,
  suggestId,
  summarizeTest,
  toInput,
  userSources,
  validateDraft,
} from "./researchSourcesView";

const builtin = (id: string, over: Partial<ResearchSource> = {}): ResearchSource => ({
  id, builtin: true, enabled: true, private: false, name: id.toUpperCase(), description: `${id} d`, kind: "builtin", secretRefs: [], missingSecrets: [], addedBy: "builtin", ...over,
});
const user = (id: string, over: Partial<ResearchSource> = {}): ResearchSource => ({
  id, builtin: false, enabled: true, private: true, name: `Name ${id}`, description: `About ${id}`, kind: "command", command: ["/bin/yc", "search", "{query}"], env: { YC_TOKEN: "{secret:YC_TOKEN}" }, secretRefs: ["YC_TOKEN"], missingSecrets: [], addedBy: "migration", ...over,
});

describe("what a save sends", () => {
  it("a built-in row is only its id and switch; a user row carries its fields without the read-only ones", () => {
    const list = [user("bookface"), builtin("web", { enabled: false })];
    const [u, b] = list.map((s) => toInput(s));
    expect(b).toEqual({ id: "web", enabled: false });
    expect(u).toEqual({ id: "bookface", enabled: true, name: "Name bookface", description: "About bookface", private: true, command: ["/bin/yc", "search", "{query}"], env: { YC_TOKEN: "{secret:YC_TOKEN}" } });
    expect(Object.keys(u)).not.toContain("secretRefs");
    expect(Object.keys(u)).not.toContain("addedBy");
  });
  it("a url source sends its address and headers, never a command", () => {
    const u = toInput(user("wiki", { kind: "url", command: undefined, env: undefined, url: "https://w.example/api?q={query}", headers: { Authorization: "Bearer {secret:W}" } }));
    expect(u).toMatchObject({ url: "https://w.example/api?q={query}", headers: { Authorization: "Bearer {secret:W}" } });
    expect(u).not.toHaveProperty("command");
    expect(u).not.toHaveProperty("env");
  });
});
describe("moving a source", () => {
  const list = [user("a"), user("b"), builtin("web")];
  it("moves one step and returns a new list; the ends refuse", () => {
    expect(moveSource(list, "a", 1)!.map((s) => s.id)).toEqual(["b", "a", "web"]);
    expect(moveSource(list, "web", -1)!.map((s) => s.id)).toEqual(["a", "web", "b"]);
    expect(moveSource(list, "a", -1)).toBeNull();
    expect(moveSource(list, "web", 1)).toBeNull();
    expect(moveSource(list, "ghost", 1)).toBeNull();
    expect(list.map((s) => s.id)).toEqual(["a", "b", "web"]);
  });
  it("announces the new position once, in the mockup's words", () => {
    expect(moveAnnouncement("Bookface (YC) search", 2, 10)).toBe("Bookface (YC) search moved to position 2 of 10");
  });
});

describe("the count of your own", () => {
  it("counts the user's sources only, against a limit of 20", () => {
    expect(SOURCES_LIMIT).toBe(20);
    expect(userSources([user("a"), builtin("web"), user("b")]).map((s) => s.id)).toEqual(["a", "b"]);
  });
});

describe("a row's words", () => {
  it("off: the web says agents can't search the web; any other says they don't search it; on says nothing", () => {
    expect(offReason(builtin("web", { enabled: false }))).toBe("Off: agents can't search the web");
    expect(offReason(user("a", { enabled: false }))).toBe("Off: agents don't search it");
    expect(offReason(user("a"))).toBeNull();
  });
  it("the meta line: Built in / the program / the address, where it came from, then a missing secret by NAME", () => {
    expect(metaLine(builtin("hn"))).toEqual([{ text: "Built in" }]);
    expect(metaLine(user("bookface"))).toEqual([{ text: "/bin/yc search {query}", mono: true }, { text: "Moved from the Architect" }]);
    expect(metaLine(user("w", { kind: "url", command: undefined, url: "https://w.example/?q={query}", addedBy: "user" }))).toEqual([{ text: "https://w.example/?q={query}", mono: true }]);
    const missing = metaLine(user("bookface", { missingSecrets: ["YC_TOKEN"], enabled: false }));
    expect(missing).toContainEqual({ text: "Missing secret YC_TOKEN", warn: true, secret: "YC_TOKEN" });
    expect(missing).toContainEqual({ text: "Off: agents don't search it" });
  });
});

describe("a failed save", () => {
  it("says what was undone and why, in one sentence, and never an empty reason", () => {
    expect(saveFailure("the new order", "Two sources share the id \"x\"")).toBe("Couldn't save the new order: Two sources share the id \"x\". The list is back to how it was; try again.");
    expect(saveFailure("that change", undefined)).toBe("Couldn't save that change: the box didn't answer. The list is back to how it was; try again.");
  });
});

describe("a test's answer", () => {
  it("works: count, seconds with one decimal, the first title", () => {
    expect(summarizeTest({ ok: true, ms: 1400, count: 8, first: { title: "How we priced our seed round" } }, true)).toEqual({ tone: "ok", text: "Works — 8 results in 1.4 s. First: “How we priced our seed round”", sample: undefined });
    expect(summarizeTest({ ok: true, ms: 900, count: 1 }, false).text).toBe("Works — 1 result in 0.9 s");
  });
  it("a private source shows at most 200 characters of the sample; an outside one shows none", () => {
    const long = "x".repeat(500);
    const priv = summarizeTest({ ok: true, ms: 1, count: 2, first: { title: "T" }, sample: long }, true);
    expect(priv.sample).toHaveLength(200);
    expect(summarizeTest({ ok: true, ms: 1, count: 2, sample: "secret stuff" }, false).sample).toBeUndefined();
  });
  it("fails: the search's own sentence", () => {
    expect(summarizeTest({ ok: false, error: "The source's secret YC_TOKEN is missing" }, true)).toEqual({ tone: "error", text: "The source's secret YC_TOKEN is missing" });
  });
});

describe("the Add / Edit form", () => {
  const ok = () => ({ ...emptyDraft(), name: "Team wiki", id: "team-wiki", description: "Our docs.", kind: "url" as const, url: "https://wiki.example/api?q={query}" });

  it("an id follows the name until the user types one, and never exceeds 30 characters", () => {
    expect(suggestId("Bookface posts")).toBe("bookface-posts");
    expect(suggestId("  Our  package registry!! ")).toBe("our-package-registry");
    expect(suggestId("9 lives")).toBe("lives");
    expect(suggestId("a".repeat(60))).toHaveLength(30);
  });

  it("a complete url source is valid and becomes the input to save (enabled, private by default)", () => {
    const v = validateDraft(ok(), { mode: "add", takenIds: [] });
    expect(v.ok).toBe(true);
    expect(draftToInput(ok(), true)).toEqual({ id: "team-wiki", enabled: true, name: "Team wiki", description: "Our docs.", private: true, url: "https://wiki.example/api?q={query}" });
  });

  it("a built-in id is refused at the id with the example the mockup gives; so is 'skills' and a taken one", () => {
    const v = validateDraft({ ...ok(), id: "packages" }, { mode: "add", takenIds: [] });
    expect(v.ok).toBe(false);
    expect(v.fields.id).toBe("“packages” is a built-in source id. Pick another, e.g. packages-mine.");
    expect(v.summary).toBe("Not added. Fix the field marked in red.");
    expect(validateDraft({ ...ok(), id: "skills" }, { mode: "add", takenIds: [] }).fields.id).toContain("built-in source id");
    expect(validateDraft({ ...ok(), id: "bookface" }, { mode: "add", takenIds: ["bookface"] }).fields.id).toBe("You already have a source with the id “bookface”.");
    expect(validateDraft({ ...ok(), id: "bookface" }, { mode: "edit", takenIds: ["bookface"] }).fields.id).toBeUndefined();
  });

  it("a credential-looking value in a credential-named header or variable gets the existing hint AT that value", () => {
    const d = { ...ok(), pairs: [{ k: "Authorization", v: "Bearer npm_8f3kQ2abcdef" }, { k: "X-Team", v: "acme" }] };
    const v = validateDraft(d, { mode: "add", takenIds: [] });
    expect(v.ok).toBe(false);
    expect(v.fields.pairs).toEqual({ 0: "Put this value in Secrets and use {secret:NAME} in a header or env value" });
    // a reference is fine
    expect(validateDraft({ ...ok(), pairs: [{ k: "Authorization", v: "Bearer {secret:WIKI_TOKEN}" }] }, { mode: "add", takenIds: [] }).ok).toBe(true);
    // the same rule for a program's variables
    const cmd = { ...emptyDraft(), name: "YC", id: "yc", description: "d", kind: "command" as const, commandText: "/bin/yc\nsearch\n{query}", pairs: [{ k: "YC_TOKEN", v: "abc123" }] };
    expect(validateDraft(cmd, { mode: "add", takenIds: [] }).fields.pairs).toEqual({ 0: "Put this value in Secrets and use {secret:NAME} in a header or env value" });
  });

  it("required fields, the program needs exactly one {query} line, the address an https url with {query}; the footer counts the fields", () => {
    const v = validateDraft({ ...emptyDraft(), kind: "command", commandText: "/bin/yc\nsearch" }, { mode: "add", takenIds: [] });
    expect(v.ok).toBe(false);
    expect(v.fields.name).toBe("Give it a name.");
    expect(v.fields.id).toBeTruthy();
    expect(v.fields.description).toBe("Say what it's good for.");
    expect(v.fields.command).toBe("One line must be exactly {query}.");
    expect(v.summary).toBe("Not added. Fix the 4 fields marked in red.");
    expect(validateDraft({ ...ok(), url: "http://x.example/?q={query}" }, { mode: "edit", takenIds: [] }).fields.url).toBe("The address must start with https://");
    expect(validateDraft({ ...ok(), url: "https://x.example/" }, { mode: "edit", takenIds: [] }).fields.url).toBe("Put {query} as one query value, e.g. ?q={query}.");
    expect(validateDraft({ ...ok(), url: "https://x.example/?q={query}", pairs: [{ k: "", v: "x" }] }, { mode: "edit", takenIds: [] }).fields.pairs).toEqual({ 0: "Give it a name." });
    expect(validateDraft({ ...emptyDraft(), name: "", kind: "url" }, { mode: "edit", takenIds: [] }).summary).toMatch(/^Not saved\./);
  });

  it("the program is one word per line; empty lines and empty pairs are dropped", () => {
    const d = { ...emptyDraft(), name: "YC", id: "yc", description: "d", kind: "command" as const, commandText: " /bin/yc \n\nsearch\n{query}\n", pairs: [{ k: "YC_TOKEN", v: "{secret:YC_TOKEN}" }, { k: "", v: "" }] };
    expect(draftToInput(d, false)).toEqual({ id: "yc", enabled: false, name: "YC", description: "d", private: true, command: ["/bin/yc", "search", "{query}"], env: { YC_TOKEN: "{secret:YC_TOKEN}" } });
  });

  it("the shape rules the box enforces are checked here too, and say so in the footer", () => {
    const d = { ...emptyDraft(), name: "YC", id: "yc", description: "d", kind: "command" as const, commandText: "yc\nsearch\n{query}\n--token=abc" };
    const v = validateDraft(d, { mode: "add", takenIds: [] });
    expect(v.ok).toBe(false);
    expect(v.summary).toMatch(/^Not added\. Put this value in Secrets/);
  });

  it("editing starts from the saved source; the id can't change; Private is as saved", () => {
    const d = draftFromSource(user("bookface", { private: false }));
    expect(d).toMatchObject({ name: "Name bookface", id: "bookface", kind: "command", commandText: "/bin/yc\nsearch\n{query}", pairs: [{ k: "YC_TOKEN", v: "{secret:YC_TOKEN}" }], private: false, idTouched: true });
    expect(draftToInput(d, true).private).toBe(false);
  });

  it("inserting a secret puts a reference in the value, never a value", () => {
    expect(insertSecret("", "YC_TOKEN")).toBe("{secret:YC_TOKEN}");
    expect(insertSecret("Bearer ", "WIKI")).toBe("Bearer {secret:WIKI}");
    expect(insertSecret("{secret:OLD}", "NEW")).toBe("{secret:NEW}");
    expect(insertSecret("abc123", "NEW")).toBe("{secret:NEW}");
  });
});
