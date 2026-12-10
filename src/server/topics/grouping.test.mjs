import { test } from "node:test";
import assert from "node:assert/strict";
import { assignMessages, groupRequests } from "./grouping.mjs";

let n = 0;
const req = (id, over = {}) => ({ id, title: id, sourceSession: "ses", sourceMessageId: `msg_${id}`, createdAt: 1000 + ++n, project: "p", commits: [], evidence: [`ev_${id}`], refs: [], inputs: [], childSessions: [], ...over });
const ids = (groups) => groups.map((g) => g.requestIds);

test("requests with nothing in common stay apart, in the order they were asked", () => {
  assert.deepEqual(ids(groupRequests([req("b"), req("a")])), [["b"], ["a"]]);
});

test("a shared commit joins requests", () => {
  const g = groupRequests([req("a", { commits: ["abc"] }), req("b"), req("c", { commits: ["abc", "def"] }), req("d", { commits: ["def"] })]);
  assert.deepEqual(ids(g), [["a", "c", "d"], ["b"]]);
  assert.deepEqual(g[0].why, ["commit"]);
});

test("a reference to another request's evidence, and an attempt input from it, join requests", () => {
  const g = groupRequests([req("a"), req("b", { refs: ["ev_a"] }), req("c"), req("d", { inputs: ["ev_c"] }), req("e", { refs: ["ev_unknown"] })]);
  assert.deepEqual(ids(g), [["a", "b"], ["c", "d"], ["e"]]);
  assert.deepEqual([g[0].why, g[1].why], [["evidence"], ["attempt input"]]);
});

test("jobs that continue one another, share a chain root or ran on one branch join the requests that started them", () => {
  const jobsByChild = new Map([
    ["c1", { id: "j1", branch: "fix-a" }],
    ["c2", { id: "j2", continues: "j1", branch: "other" }],
    ["c3", { id: "j3", branch: "fix-a" }],
    ["c4", { id: "j4", rootJobId: "root" }],
    ["c5", { id: "j5", rootJobId: "root" }],
    ["c6", { id: "j6", branch: "lonely" }],
  ]);
  const g = groupRequests([req("a", { childSessions: ["c1"] }), req("b", { childSessions: ["c2"] }), req("c", { childSessions: ["c3"] }), req("d", { childSessions: ["c4"] }), req("e", { childSessions: ["c5"] }), req("f", { childSessions: ["c6"] }), req("g", { childSessions: ["c-no-record"] })], jobsByChild);
  assert.deepEqual(ids(g), [["a", "b", "c"], ["d", "e"], ["f"], ["g"]]);
  assert.deepEqual(g[0].why, ["branch", "continues"]);
});

test("grouping is the same whatever the order requests arrive in", () => {
  const a = req("a", { commits: ["x"] });
  const b = req("b");
  const c = req("c", { commits: ["x"] });
  assert.deepEqual(groupRequests([a, b, c]), groupRequests([c, b, a]));
});

const human = (id, at) => ({ id, at });
const byId = (...rs) => new Map(rs.map((r) => [r.id, r]));

test("a message that is a request's source belongs to its group; the others follow the request whose source message came last before them; earlier ones belong to none", () => {
  const a = req("a", { createdAt: 10 });
  const b = req("b", { createdAt: 20 });
  const c = req("c", { createdAt: 30, commits: ["z"] });
  const d = req("d", { createdAt: 40, commits: ["z"] });
  const groups = groupRequests([a, b, c, d]); // [[a],[b],[c,d]]
  const humans = [human("early", 1), human("msg_a", 10), human("talk1", 12), human("msg_b", 20), human("talk2", 25), human("msg_c", 30), human("talk3", 35), human("msg_d", 40), human("talk4", 50)];
  const { assignment, starts } = assignMessages(groups, byId(a, b, c, d), humans);
  assert.deepEqual([...assignment], [["early", null], ["msg_a", 0], ["talk1", 0], ["msg_b", 1], ["talk2", 1], ["msg_c", 2], ["talk3", 2], ["msg_d", 2], ["talk4", 2]]);
  assert.deepEqual(starts, [10, 20, 30]);
});

test("a group whose source messages are not among the messages read has no start and receives only what it owns", () => {
  const a = req("a", { createdAt: 10 });
  const b = req("b", { createdAt: 20 });
  const { assignment, starts } = assignMessages(groupRequests([a, b]), byId(a, b), [human("msg_b", 20), human("later", 30)]);
  assert.deepEqual(starts, [null, 20]);
  assert.deepEqual([...assignment], [["msg_b", 1], ["later", 1]]);
});

test("when groups interleave, what is said after a request goes with that request's group", () => {
  const a = req("a", { createdAt: 10, commits: ["z"] });
  const b = req("b", { createdAt: 20 });
  const c = req("c", { createdAt: 30, commits: ["z"] });
  const groups = groupRequests([a, b, c]); // [[a,c],[b]]
  const humans = [human("msg_a", 10), human("t1", 15), human("msg_b", 20), human("t2", 25), human("msg_c", 30), human("t3", 35)];
  const { assignment } = assignMessages(groups, byId(a, b, c), humans);
  assert.deepEqual([...assignment], [["msg_a", 0], ["t1", 0], ["msg_b", 1], ["t2", 1], ["msg_c", 0], ["t3", 0]]);
});
