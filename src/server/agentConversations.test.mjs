// An agent's conversations: the listing (newest first), the handoff chain as ONE entry, and the project derived from the tasks a
// conversation started — pure logic, no I/O.
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentOfDirectory, buildAgentConversations, projectsOfConversation } from "./agentConversations.mjs";

const sess = (id, title, created, updated) => ({ id, title, time: { created, updated } });
const job = (parent, slug, name, createdAt) => ({ parentSessionID: parent, project: slug ? { slug, name } : undefined, createdAt });

test("lists an agent's conversations newest first, each with its title and times", () => {
  const out = buildAgentConversations({
    slug: "dev",
    sessions: [sess("a", "Old one", 100, 200), sess("b", "Fresh", 300, 900), sess("c", "Middle", 250, 500)],
  });
  assert.deepEqual(out.map((c) => c.id), ["b", "c", "a"]);
  assert.deepEqual(out[0], { id: "b", slug: "dev", title: "Fresh", createdAt: 300, updatedAt: 900, parts: 1, earlierIds: [], projects: [] });
});

test("a conversation continued after a handoff is ONE entry: the live end, with the chain's oldest start and newest update", () => {
  const next = { ses_1: "ses_2", ses_2: "ses_3" };
  const out = buildAgentConversations({
    slug: "manta",
    sessions: [sess("ses_1", "Orchestration layer", 100, 400), sess("ses_2", "Orchestration layer", 400, 700), sess("ses_3", "Orchestration layer", 700, 800), sess("other", "Release notes", 50, 60)],
    successorOf: (id) => next[id] ?? null,
  });
  assert.equal(out.length, 2, "three sessions of one chain plus another conversation");
  const chain = out.find((c) => c.id === "ses_3");
  assert.equal(chain.parts, 3);
  assert.deepEqual(chain.earlierIds, ["ses_1", "ses_2"], "oldest first");
  assert.equal(chain.createdAt, 100);
  assert.equal(chain.updatedAt, 800);
  assert.deepEqual(out.map((c) => c.id), ["ses_3", "other"]);
});

test("a session whose successor is not in the agent's home stays its own entry (the link is not followed out of the list)", () => {
  const out = buildAgentConversations({ slug: "dev", sessions: [sess("x", "T", 1, 2)], successorOf: () => "elsewhere" });
  assert.deepEqual(out.map((c) => c.id), ["x"]);
  assert.equal(out[0].parts, 1);
});

test("a cyclic (corrupt) chain terminates and no session goes missing from the list", () => {
  const next = { a: "b", b: "a" };
  const out = buildAgentConversations({ slug: "dev", sessions: [sess("a", "", 1, 2), sess("b", "", 3, 4)], successorOf: (id) => next[id] });
  const covered = out.flatMap((c) => [c.id, ...c.earlierIds]).sort();
  assert.deepEqual(covered, ["a", "b"]);
});

test("the project is the newest task's; the others follow, each project once (a task started in two projects reads as the newest + 1)", () => {
  const jobs = [job("a", "ronda", "Ronda", 100), job("a", "manta", "MantaUI", 300), job("a", "ronda", "Ronda", 200)];
  const [c] = buildAgentConversations({ slug: "manta", sessions: [sess("a", "Fix CI cache misses", 1, 9)], jobs });
  assert.deepEqual(c.projects, [{ slug: "manta", name: "MantaUI" }, { slug: "ronda", name: "Ronda" }]);
});

test("a conversation that only talked has no project", () => {
  const [c] = buildAgentConversations({ slug: "dev", sessions: [sess("a", "Explain the session graph", 1, 2)], jobs: [job("someone-else", "ronda", "Ronda", 5)] });
  assert.deepEqual(c.projects, []);
});

test("a task with no project (a plain delegate) names nothing; a task of an EARLIER part of the chain still counts for the conversation", () => {
  assert.deepEqual(projectsOfConversation([job("a", undefined, "", 10)], ["a"]), []);
  const out = buildAgentConversations({
    slug: "manta",
    sessions: [sess("old", "T", 1, 2), sess("new", "T", 3, 4)],
    successorOf: (id) => (id === "old" ? "new" : null),
    jobs: [job("old", "manta", "MantaUI", 10)],
  });
  assert.deepEqual(out[0].projects, [{ slug: "manta", name: "MantaUI" }]);
});

test("agentOfDirectory: a session in an agent's home is that agent's conversation; any other folder is nobody's", () => {
  const agents = [{ slug: "dev", homes: ["/m/agents/dev/home", "/real/agents/dev/home"] }, { slug: "seo", homes: ["/m/agents/seo/home"] }];
  assert.equal(agentOfDirectory("/m/agents/dev/home", agents), "dev");
  assert.equal(agentOfDirectory("/real/agents/dev/home/", agents), "dev", "another spelling of the same home, trailing slash ignored");
  assert.equal(agentOfDirectory("/m/agents/dev/home/sub", agents), null, "a subfolder is not the home");
  assert.equal(agentOfDirectory("/projects/ronda", agents), null);
  assert.equal(agentOfDirectory("", agents), null);
});
