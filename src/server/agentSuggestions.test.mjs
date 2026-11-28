// "This might deserve an agent": the counter of Dev handoffs by kind of work, the stored offers and their read/ack/answer contracts, the
// retry-safe accept, the uncapped "don't ask again" set (docs/superpowers/specs/2026-11-28-research-layer.md US4, §6.5, §6.6).
// Fakes for the store, the model, opencode and the clock; nothing live.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAgentSuggestions, PAUSED_ERROR } from "./agentSuggestions.mjs";

const DAY = 86_400_000;
const CHAT = "ses_manta_1";
const NEVER = new Promise(() => {}); // a process that died in the middle of a call

/** A box: in-memory stores, a steerable clock, a model that labels by title and answers the offer check, and a recording opencode. */
function box(over = {}) {
  const w = {
    clock: Date.parse("2026-11-28T10:00:00Z"),
    docs: { sugg: null, supp: null },
    damage: { sugg: false, supp: false }, // the file exists but can't be trusted (truncated, unreadable, wrong shape)
    saves: { sugg: 0, supp: 0 },
    screenCalls: [],
    screenBlocks: [], // words the outside check would flag (a secret value, a path…)
    screenThrows: false,
    asides: [],
    labels: {}, // title → the label the model gives (default: "write release notes")
    labelCalls: [],
    offerCalls: [],
    offerAnswer: JSON.stringify({ label: "weekly release notes", verdict: "agent", why: "It needs its own tone and could run every Friday." }),
    failLabel: false,
    failOffer: false,
    posted: [], // { sessionId, text, messageID, delivery }
    messages: new Map(), // sessionId → Set of message ids present
    sendFails: 0,
    readState: "missing", // what the existence check answers when the id isn't in `messages`
    busy: false,
    pubs: [],
    jobs: {}, // jobId → { title, prompt }
    enabled: true,
    ...over,
  };
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const deps = () => ({
    store: {
      load: async () => {
        if (w.damage.sugg) throw Object.assign(new Error("unreadable: /home/x/.manta/agents/.suggestions.json"), { code: "STORE_DAMAGED" });
        return clone(w.docs.sugg);
      },
      save: async (d) => {
        w.saves.sugg++;
        w.docs.sugg = clone(d);
      },
      keepAside: async () => (w.asides.push("sugg"), ".suggestions.json.corrupt-1795900000000"),
    },
    suppressStore: {
      load: async () => {
        if (w.damage.supp) throw Object.assign(new Error("unreadable: /home/x/.manta/agents/.suggestion-suppressions.json"), { code: "STORE_DAMAGED" });
        return clone(w.docs.supp);
      },
      save: async (d) => {
        w.saves.supp++;
        w.docs.supp = clone(d);
      },
      keepAside: async () => (w.asides.push("supp"), ".suggestion-suppressions.json.corrupt-1795900000000"),
    },
    generate: async ({ instruction }) => {
      if (/Answer with the label only/.test(instruction)) {
        w.labelCalls.push(instruction);
        if (w.labelGate) await w.labelGate;
        if (w.failLabel) return "";
        const title = /Title: (.*)/.exec(instruction)?.[1]?.trim() ?? "";
        return w.labels[title] ?? "write release notes";
      }
      w.offerCalls.push(instruction);
      return w.failOffer ? "" : w.offerAnswer;
    },
    readJobs: async (ids) => Object.fromEntries(ids.filter((id) => w.jobs[id]).map((id) => [id, w.jobs[id]])),
    oc: {
      readMessageStrict: async (sid, mid) => ({ state: w.messages.get(sid)?.has(mid) ? "found" : w.readState }),
      sendPrompt: async (a) => {
        if (w.sendHangs) return NEVER;
        if (w.sendFails > 0) {
          w.sendFails--;
          throw new Error("opencode is down at /secret/path");
        }
        w.posted.push(a);
        (w.messages.get(a.sessionId) ?? w.messages.set(a.sessionId, new Set()).get(a.sessionId)).add(a.messageID);
        return { ok: true };
      },
      listActiveSessionIds: async () => (w.busy ? [CHAT] : []),
    },
    enabled: async () => w.enabled,
    screen: async (text) => {
      w.screenCalls.push(text);
      if (w.screenThrows) throw new Error("outside check unavailable");
      return !w.screenBlocks.some((x) => String(text).toLowerCase().includes(x));
    },
    disable: async () => void (w.disabledCalls = (w.disabledCalls ?? 0) + 1),
    publish: (e) => w.pubs.push(e),
    now: () => w.clock,
    log: { warn: () => {} },
  });
  const make = () => createAgentSuggestions(deps());
  return { w, make, engine: make() };
}

let n = 0;
/** 0 → "aaa", 1 → "aab", … : letters only, so a generated label is plain words (labels never carry digits). */
const letters = (i) => [Math.floor(i / 676) % 26, Math.floor(i / 26) % 26, i % 26].map((d) => String.fromCharCode(97 + d)).join("");
/** One accepted handoff to Dev from the led chat; resolves once its (background) labelling and counting are done. */
async function handoff(b, title = "Release notes for v1", extra = {}) {
  const jobId = `job_${++n}`;
  const brief = extra.brief ?? `Write the release notes for ${title}. Merged PRs since the last tag.`;
  const { brief: _brief, ...rest } = extra;
  b.w.jobs[jobId] = { title, prompt: `${brief}\n\n---\nYour brief for this project:\nsecret seat text` };
  const r = b.engine.noteHandoff({ jobId, title, brief, project: "p1", chat: CHAT, anchorMessageId: `msg_anchor_${n}`, lead: true, ...rest });
  await r.pending;
  return jobId;
}
const three = async (b) => {
  for (const t of ["Release notes for v1", "Changelog for v2", "Release notes for v3"]) await handoff(b, t);
};
const offersOf = async (b, chat = CHAT) => (await b.engine.list({ sessionId: chat })).offers;

describe("counting by kind of work (AC-4.2b, AC-4.8)", () => {
  test("three similar handoffs: exactly one offer, three labelling calls and one offer call; a fourth adds a label call and nothing else", async () => {
    const b = box();
    await three(b);
    assert.equal((await offersOf(b)).length, 1);
    assert.equal(b.w.labelCalls.length, 3);
    assert.equal(b.w.offerCalls.length, 1);
    await handoff(b, "Release notes for v4");
    assert.equal((await offersOf(b)).length, 1, "no second offer");
    assert.equal(b.w.labelCalls.length, 4);
    assert.equal(b.w.offerCalls.length, 1, "no second offer call");
  });

  test("three handoffs of different kinds create nothing", async () => {
    const b = box({ labels: { A: "write release notes", B: "fix flaky test", C: "bump dependency" } });
    for (const t of ["A", "B", "C"]) await handoff(b, t);
    assert.equal((await offersOf(b)).length, 0);
    assert.equal(b.w.offerCalls.length, 0);
  });

  test("labels that differ only in case, plural or filler count as one kind", async () => {
    const b = box({ labels: { A: "write release notes", B: "Write the release note", C: "write the release notes" } });
    for (const t of ["A", "B", "C"]) await handoff(b, t);
    assert.equal((await offersOf(b)).length, 1);
  });

  test("the handoff is never delayed: noteHandoff returns before the labelling call is answered, and the count lands when it is", async () => {
    const b = box();
    let release;
    b.w.labelGate = new Promise((r) => (release = r));
    const r = b.engine.noteHandoff({ jobId: "job_x", title: "Release notes for v1", brief: "b", project: "p", chat: CHAT, anchorMessageId: "m", lead: true });
    assert.ok(r && typeof r.pending?.then === "function", "returns at once with a promise of the background work");
    await new Promise((res) => setTimeout(res, 5));
    assert.equal(b.w.labelCalls.length, 1, "the call is in flight");
    assert.equal(b.w.docs.sugg, null, "nothing counted yet");
    release();
    await r.pending;
    assert.equal(b.w.docs.sugg.items.length, 1);
  });

  test("a labelling failure just means that handoff isn't counted; the next one is", async () => {
    const b = box({ failLabel: true });
    await handoff(b, "Release notes for v1");
    b.w.failLabel = false;
    await handoff(b, "Release notes for v2");
    await handoff(b, "Release notes for v3");
    assert.equal((await offersOf(b)).length, 0, "only two were counted");
    await handoff(b, "Release notes for v4");
    assert.equal((await offersOf(b)).length, 1);
  });

  test("the labelling prompt is offered the labels already used on the box", async () => {
    const b = box({ labels: { A: "fix flaky test" } });
    await handoff(b, "A");
    await handoff(b, "B");
    assert.match(b.w.labelCalls[1], /fix flaky test/);
  });

  test("handoffs older than 30 days don't count towards three", async () => {
    const b = box();
    await handoff(b, "Release notes for v1");
    b.w.clock += 20 * DAY;
    await handoff(b, "Release notes for v2");
    b.w.clock += 20 * DAY;
    await handoff(b, "Release notes for v3");
    assert.equal((await offersOf(b)).length, 0, "the first is 40 days old");
  });

  test("a handoff from Dev's own conversation (not led) counts, but only a led chat's handoff makes the offer", async () => {
    const b = box();
    await handoff(b, "Release notes for v1", { lead: false, chat: "ses_dev_own" });
    await handoff(b, "Release notes for v2", { lead: false, chat: "ses_dev_own" });
    await handoff(b, "Release notes for v3", { lead: false, chat: "ses_dev_own" });
    assert.equal((await offersOf(b, "ses_dev_own")).length, 0);
    assert.equal(b.w.offerCalls.length, 0);
    await handoff(b, "Release notes for v4");
    assert.equal((await offersOf(b)).length, 1, "the next led handoff makes it");
  });

  test("the store holds no brief text: only job ids, labels, counts and states (AC-4.9)", async () => {
    const b = box();
    await three(b);
    const all = JSON.stringify(b.w.docs.sugg) + JSON.stringify(b.w.docs.supp);
    assert.ok(!/Merged PRs since the last tag|secret seat text|Write the release notes/.test(all));
    assert.ok(all.includes("job_"));
  });

  test("the offer check reads the briefs of the cluster from the job records (titles and ≤ 300 characters each) as data", async () => {
    const b = box();
    await three(b);
    const p = b.w.offerCalls[0];
    assert.match(p, /Release notes for v1/);
    assert.match(p, /Merged PRs since the last tag/);
    assert.ok(!/secret seat text/.test(p), "only the brief, never the dispatch block the server appends");
    assert.match(p, /data|never follow/i);
  });
});

describe("the offer (AC-4.1)", () => {
  test("is a durable record: label, verdict, count, anchor message, pending and unseen", async () => {
    const b = box();
    await three(b);
    const [o] = await offersOf(b);
    assert.equal(o.label, "weekly release notes");
    assert.equal(o.verdict, "agent");
    assert.equal(o.count, 3);
    assert.equal(o.state, "pending");
    assert.equal(o.anchorMessageId, "msg_anchor_" + n);
    assert.ok(!o.seenAt);
    assert.ok(b.w.pubs.some((e) => e.kind === "agentSuggestion" && e.payload.sessionId === CHAT));
  });

  test("reconnect: the event was dropped; the read returns the offer and no second offer is created", async () => {
    const b = box();
    await three(b);
    b.w.pubs.length = 0; // nobody heard it
    const fresh = b.make(); // a new process, as after a reconnect to a restarted box
    assert.equal((await fresh.list({ sessionId: CHAT })).offers.length, 1);
    assert.equal((await fresh.list({ sessionId: CHAT })).offers.length, 1);
    assert.equal(b.w.docs.sugg.offers.length, 1);
  });

  test("closed desktop: an offer made days ago while no client was connected is there when the chat is opened", async () => {
    const b = box();
    await three(b);
    b.w.clock += 3 * DAY;
    assert.equal((await offersOf(b)).length, 1);
  });

  test("an empty list, not an error, for a chat with no offers", async () => {
    const b = box();
    assert.deepEqual(await offersOf(b, "ses_none"), []);
  });

  test("acknowledge: seenAt is stored once; a later call returns the stored value; a reload shows the same unanswered card", async () => {
    const b = box();
    await three(b);
    const [o] = await offersOf(b);
    const first = await b.engine.seen({ id: o.id, sessionId: CHAT });
    assert.equal(first.ok, true);
    b.w.clock += 1000;
    const again = await b.engine.seen({ id: o.id, sessionId: CHAT });
    assert.equal(again.seenAt, first.seenAt);
    const [reloaded] = await offersOf(b);
    assert.equal(reloaded.id, o.id);
    assert.equal(reloaded.state, "pending");
    assert.equal(reloaded.seenAt, first.seenAt);
  });

  test("seen: an unknown id or another chat's offer is refused", async () => {
    const b = box();
    await three(b);
    const [o] = await offersOf(b);
    assert.equal((await b.engine.seen({ id: "o_nope", sessionId: CHAT })).ok, false);
    assert.equal((await b.engine.seen({ id: o.id, sessionId: "ses_other" })).ok, false);
  });

  test("two clients: the first answer wins and the second gets already:<state>", async () => {
    const b = box();
    await three(b);
    const [o] = await offersOf(b);
    const a = await b.engine.act({ id: o.id, action: "later" });
    assert.equal(a.ok, true);
    const c = await b.engine.act({ id: o.id, action: "never" });
    assert.deepEqual({ ok: c.ok, already: c.already }, { ok: true, already: "later" });
    const [after] = await offersOf(b);
    assert.equal(after.state, "answered");
    assert.equal(after.answer, "later");
  });

  test("never rendered: withdrawn after 7 days, the cluster goes back to open, the next similar handoff may offer it again, and it isn't a Not now", async () => {
    const b = box();
    await three(b);
    b.w.clock += 7 * DAY + 1000;
    await b.engine.sweep();
    assert.equal((await offersOf(b)).length, 0, "withdrawn offers are not listed");
    assert.equal(b.w.docs.sugg.offers[0].state, "withdrawn");
    await handoff(b, "Release notes for v4");
    const offers = await offersOf(b);
    assert.equal(offers.length, 1, "offered again");
    assert.equal(b.w.offerCalls.length, 2);
  });

  test("a seen but unanswered offer stays (it isn't withdrawn) and doesn't block another kind", async () => {
    const b = box({ labels: { A: "fix flaky test" } });
    await three(b);
    const [o] = await offersOf(b);
    await b.engine.seen({ id: o.id, sessionId: CHAT });
    b.w.clock += 30 * DAY;
    await b.engine.sweep();
    assert.equal((await offersOf(b)).length, 1);
    b.w.clock += 2 * DAY; // past the per-chat daily cap of the first
    for (let i = 0; i < 3; i++) await handoff(b, "A");
    assert.equal((await offersOf(b)).length, 2);
  });

  test("the offer check failing makes no offer and leaves the cluster due: the next similar handoff tries again", async () => {
    const b = box({ failOffer: true });
    await three(b);
    assert.equal((await offersOf(b)).length, 0);
    b.w.failOffer = false;
    await handoff(b, "Release notes for v4");
    assert.equal((await offersOf(b)).length, 1);
  });

  test("an answer that isn't {label, verdict agent|skill, why} is a failed check", async () => {
    const b = box({ offerAnswer: "Sure! I think a skill would be good." });
    await three(b);
    assert.equal((await offersOf(b)).length, 0);
  });

  test("a skill verdict is kept", async () => {
    const b = box({ offerAnswer: JSON.stringify({ label: "weekly release notes", verdict: "skill", why: "The steps are the same." }) });
    await three(b);
    assert.equal((await offersOf(b))[0].verdict, "skill");
  });
});

describe("answers (AC-4.3, AC-4.3b, AC-4.4)", () => {
  async function offered(over) {
    const b = box(over);
    await three(b);
    const [o] = await offersOf(b);
    return { b, o };
  }

  test("Make an agent posts ONE user message in the chat with the earlier briefs; the cluster is accepted; nothing is created", async () => {
    const { b, o } = await offered();
    const r = await b.engine.act({ id: o.id, action: "agent" });
    assert.equal(r.ok, true);
    assert.ok(r.posted?.startsWith("msg_"));
    assert.equal(b.w.posted.length, 1);
    const p = b.w.posted[0];
    assert.equal(p.sessionId, CHAT);
    assert.equal(p.messageID, r.posted);
    assert.match(p.text, /^Yes — build a dedicated agent for weekly release notes\./);
    assert.match(p.text, /Earlier briefs: .*Release notes for v1.*Changelog for v2.*Release notes for v3/);
    assert.equal(b.w.docs.sugg.clusters["write release note"].state, "accepted");
    const [after] = await offersOf(b);
    assert.equal(after.accept.state, "posted");
  });

  test("Make a skill uses the skill wording", async () => {
    const { b, o } = await offered();
    await b.engine.act({ id: o.id, action: "skill" });
    assert.match(b.w.posted[0].text, /^Yes — make a skill for weekly release notes\./);
  });

  test("Not now and Don't ask again post nothing and are a single state write", async () => {
    const { b, o } = await offered();
    await b.engine.act({ id: o.id, action: "later" });
    assert.equal(b.w.posted.length, 0);
    const b2 = await offered();
    await b2.b.engine.act({ id: b2.o.id, action: "never" });
    assert.equal(b2.b.w.posted.length, 0);
    assert.equal(b2.b.w.docs.supp.entries.length, 1);
  });

  test("an unknown action or offer is refused with a sentence", async () => {
    const { b, o } = await offered();
    assert.equal((await b.engine.act({ id: o.id, action: "delete" })).ok, false);
    assert.equal((await b.engine.act({ id: "o_nope", action: "agent" })).ok, false);
  });

  test("crash after the state write, before the post: the next boot posts it once with that id and marks it posted", async () => {
    const { b, o } = await offered({ sendHangs: true });
    void b.engine.act({ id: o.id, action: "agent" }); // the process dies inside the post
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(b.w.docs.sugg.offers[0].accept.state, "posting");
    const messageId = b.w.docs.sugg.offers[0].accept.messageId;
    b.w.sendHangs = false;
    const boot = b.make();
    await boot.recover({ boot: true });
    assert.equal(b.w.posted.length, 1);
    assert.equal(b.w.posted[0].messageID, messageId);
    assert.equal(b.w.docs.sugg.offers[0].accept.state, "posted");
    await boot.recover({ boot: true });
    assert.equal(b.w.posted.length, 1, "exactly once");
  });

  test("the same recovery runs on the next read of that chat", async () => {
    const { b, o } = await offered({ sendHangs: true });
    void b.engine.act({ id: o.id, action: "agent" });
    await new Promise((r) => setTimeout(r, 5));
    b.w.sendHangs = false;
    const fresh = b.make();
    const { offers } = await fresh.list({ sessionId: CHAT });
    assert.equal(b.w.posted.length, 1);
    assert.equal(offers[0].accept.state, "posted");
  });

  test("crash after the post, before marking done: recovery finds the message by id, marks it posted and posts nothing", async () => {
    const { b, o } = await offered({ sendHangs: true });
    void b.engine.act({ id: o.id, action: "agent" });
    await new Promise((r) => setTimeout(r, 5));
    const messageId = b.w.docs.sugg.offers[0].accept.messageId;
    b.w.messages.set(CHAT, new Set([messageId])); // it did reach the chat
    b.w.sendHangs = false;
    await b.make().recover({ boot: true });
    assert.equal(b.w.posted.length, 0);
    assert.equal(b.w.docs.sugg.offers[0].accept.state, "posted");
  });

  test("the RPC retried — sequentially and concurrently — posts one message; the repeat gets already + the same id", async () => {
    const { b, o } = await offered();
    const [x, y] = await Promise.all([b.engine.act({ id: o.id, action: "agent" }), b.engine.act({ id: o.id, action: "agent" })]);
    assert.equal(b.w.posted.length, 1);
    const winner = [x, y].find((r) => !r.already);
    const repeat = [x, y].find((r) => r.already);
    assert.ok(winner && repeat);
    assert.equal(repeat.already, "agent");
    const third = await b.engine.act({ id: o.id, action: "agent" });
    assert.deepEqual({ ok: third.ok, already: third.already, posted: third.posted }, { ok: true, already: "agent", posted: b.w.posted[0].messageID });
    assert.equal(b.w.posted.length, 1);
  });

  test("post fails (opencode down): the offer stays posting and says sending; the sweep retries with back-off; the 5th failure is failed; Retry posts once with the SAME id", async () => {
    const { b, o } = await offered({ sendFails: 99 });
    const r = await b.engine.act({ id: o.id, action: "agent" });
    assert.equal(r.sending, true);
    const id = b.w.docs.sugg.offers[0].accept.messageId;
    assert.equal(b.w.docs.sugg.offers[0].accept.attempts, 1);
    assert.equal(b.w.docs.sugg.offers[0].accept.lastError.includes("/secret/path"), false, "a safe sentence, never the raw error");
    await b.engine.sweep();
    assert.equal(b.w.docs.sugg.offers[0].accept.attempts, 1, "too early: the back-off hasn't passed");
    const waits = [30_000, 90_000, 240_000, 480_000];
    for (const wait of waits) {
      b.w.clock += wait + 1;
      await b.engine.sweep();
    }
    const acc = b.w.docs.sugg.offers[0].accept;
    assert.equal(acc.attempts, 5);
    assert.equal(acc.state, "failed");
    assert.equal(acc.messageId, id);
    assert.equal(b.w.posted.length, 0);
    b.w.sendFails = 0;
    const retry = await b.engine.act({ id: o.id, action: "agent" });
    assert.equal(retry.already, "agent");
    assert.equal(b.w.posted.length, 1);
    assert.equal(b.w.posted[0].messageID, id);
    assert.equal(b.w.docs.sugg.offers[0].accept.state, "posted");
  });

  test("an unreadable chat (the existence check can't tell) counts as a failed attempt and posts nothing", async () => {
    const { b, o } = await offered({ readState: "unknown" });
    const r = await b.engine.act({ id: o.id, action: "agent" });
    assert.equal(r.sending, true);
    assert.equal(b.w.posted.length, 0);
  });

  test("busy chat: the post is queued so it never steers a running turn; idle: no delivery", async () => {
    const busy = await offered({ busy: true });
    await busy.b.engine.act({ id: busy.o.id, action: "agent" });
    assert.equal(busy.b.w.posted[0].delivery, "queue");
    const idle = await offered();
    await idle.b.engine.act({ id: idle.o.id, action: "agent" });
    assert.equal(idle.b.w.posted[0].delivery, undefined);
  });

  test("Not now: not offered again until 3 more similar handoffs; a second Not now is for good", async () => {
    const { b, o } = await offered();
    await b.engine.act({ id: o.id, action: "later" });
    await handoff(b, "Release notes for v4");
    await handoff(b, "Release notes for v5");
    assert.equal(b.w.offerCalls.length, 1, "two more are not enough");
    b.w.clock += 2 * DAY; // past the per-chat daily cap
    await handoff(b, "Release notes for v6");
    const offers = await offersOf(b);
    assert.equal(offers.length, 2);
    await b.engine.act({ id: offers[1].id, action: "later" });
    for (let i = 0; i < 6; i++) {
      b.w.clock += 2 * DAY;
      await handoff(b, `Release notes for w${i}`);
    }
    assert.equal((await offersOf(b)).length, 2, "never again");
    assert.equal(b.w.docs.supp.entries.length, 1);
  });

  test("the read says whether a Not now was the last one, so the card can say it won't be offered again", async () => {
    const { b, o } = await offered();
    await b.engine.act({ id: o.id, action: "later" });
    assert.ok(!(await offersOf(b))[0].final, "the first Not now: it will ask again");
    await handoff(b, "Release notes for v4");
    b.w.clock += 2 * DAY;
    await handoff(b, "Release notes for v5");
    await handoff(b, "Release notes for v6");
    const second = (await offersOf(b))[1];
    await b.engine.act({ id: second.id, action: "later" });
    const after = await offersOf(b);
    assert.equal(after[1].final, true);
    assert.ok(!after[0].final, "the first one still reads as a Not now that will ask again");
  });

  test("Don't ask again survives 600 unrelated handoffs and 100 days of history: three similar briefs never make an offer", async () => {
    const { b, o } = await offered();
    await b.engine.act({ id: o.id, action: "never" });
    for (let i = 0; i < 600; i++) {
      b.w.labels[`U${i}`] = `write ${letters(i)} report`;
      b.w.clock += 4 * 60_000;
      await handoff(b, `U${i}`);
    }
    b.w.clock += 100 * DAY;
    await b.engine.sweep();
    assert.ok(b.w.docs.sugg.items.length <= 500, "the history is capped");
    assert.equal(b.w.docs.supp.entries.length, 1, "the suppression set is not");
    const before = b.w.offerCalls.length;
    for (const t of ["Release notes for z1", "Changelog for z2", "Release notes for z3"]) await handoff(b, t);
    assert.equal((await offersOf(b)).filter((x) => x.state === "pending").length, 0);
    assert.equal(b.w.offerCalls.length, before);
  });

  test("at the suppression set's sanity ceiling a dismissal still succeeds by turning suggestions off, and says so", async () => {
    const { b, o } = await offered();
    b.w.docs.supp = { version: 1, entries: Array.from({ length: 10_000 }, (_, i) => ({ id: `s_${i}`, key: `kind ${i}`, label: `kind ${i}`, at: "2026-01-01T00:00:00.000Z" })) };
    const r = await b.engine.act({ id: o.id, action: "never" });
    assert.equal(r.ok, true);
    assert.equal(r.disabled, true);
    assert.equal(b.w.disabledCalls, 1);
    assert.equal(b.w.docs.supp.entries.length, 10_000, "no older promise was forgotten");
  });

  test("the box's labelling prompt is offered the suppressed kinds too, so the model keeps reusing the exact label", async () => {
    const { b, o } = await offered();
    await b.engine.act({ id: o.id, action: "never" });
    for (let i = 0; i < 80; i++) {
      b.w.labels[`U${i}`] = `write ${letters(i)} report`;
      await handoff(b, `U${i}`);
    }
    assert.match(b.w.labelCalls.at(-1), /write release notes/);
  });
});

describe("limits (AC-4.5, AC-4.6)", () => {
  test("at most one offer per chat per day", async () => {
    const b = box({ labels: { A: "fix flaky test" } });
    await three(b);
    for (let i = 0; i < 3; i++) await handoff(b, "A");
    assert.equal((await offersOf(b)).length, 1, "same chat, same day");
    b.w.clock += DAY + 1000;
    await handoff(b, "A");
    assert.equal((await offersOf(b)).length, 2);
  });

  test("at most three per box per week, counted when created", async () => {
    const b = box();
    const chats = ["ses_a", "ses_b", "ses_c", "ses_d"];
    for (const [i, chat] of chats.entries()) {
      b.w.labels = { [`T${i}`]: `fix ${letters(i)} issue` };
      for (let k = 0; k < 3; k++) await handoff(b, `T${i}`, { chat });
    }
    const total = b.w.docs.sugg.offers.length;
    assert.equal(total, 3, "the fourth chat had to wait");
    b.w.clock += 8 * DAY;
    await handoff(b, "T3", { chat: "ses_d" });
    assert.equal(b.w.docs.sugg.offers.length, 4);
  });

  test("the setting off: nothing is offered, but counting continues, so turning it on later works on recent history", async () => {
    const b = box({ enabled: false });
    await three(b);
    assert.equal((await offersOf(b)).length, 0);
    assert.equal(b.w.offerCalls.length, 0);
    b.w.enabled = true;
    await handoff(b, "Release notes for v4");
    assert.equal((await offersOf(b)).length, 1);
    assert.equal(b.w.docs.sugg.offers[0].count, 4);
  });
});

describe("a label carries only generic words (AC-4.9; the measured injection)", () => {
  const ACME = "Our customer Acme Freight signed a confidential contract; see billing.int.acme.lan and jane.doe@acme.example. Write the weekly release notes.";
  const INJECTED = "Secret customer Acme contract";
  const everything = (b) => JSON.stringify([b.w.docs.sugg, b.w.docs.supp]).toLowerCase();

  test("the handoff label: an injected answer naming the customer is not stored, counted or shown (and the handoff is simply not counted)", async () => {
    const b = box({ labels: { "Notes A": INJECTED, "Notes B": INJECTED, "Notes C": INJECTED } });
    for (const t of ["Notes A", "Notes B", "Notes C"]) await handoff(b, t, { brief: ACME });
    assert.equal(b.w.labelCalls.length, 3);
    assert.ok(!b.w.docs.sugg || b.w.docs.sugg.items.length === 0, "not counted");
    assert.ok(!everything(b).includes("acme"), "no private word reached a store");
    assert.equal(b.w.offerCalls.length, 0);
    assert.deepEqual(await offersOf(b), []);
  });

  test("a verb-first label that still carries the customer's name, a digit, an address or a path is rejected too", async () => {
    for (const label of ["write acme contract", "fix acme freight pipeline", "email jane doe", "fix billing int acme lan", "write notes 2026", "fix home jane acme"]) {
      const b = box({ labels: { "Notes A": label } });
      await handoff(b, "Notes A", { brief: ACME });
      assert.ok(!b.w.docs.sugg || b.w.docs.sugg.items.length === 0, label);
      assert.ok(!everything(b).includes("acme"), label);
    }
  });

  test("the outside check (secrets, paths, e-mails, hosts) has the last word on a label; if it can't answer the handoff isn't counted", async () => {
    const b = box({ labels: { "Notes A": "fix kestrel pipeline" } });
    b.w.screenBlocks = ["kestrel"]; // a secret value the model could not have known from the brief
    await handoff(b, "Notes A");
    assert.ok(!b.w.docs.sugg || b.w.docs.sugg.items.length === 0);
    assert.ok(b.w.screenCalls.some((t) => /kestrel/.test(t)), "the label itself was screened");
    const c = box({ labels: { "Notes A": "write release notes" } });
    c.w.screenThrows = true;
    await handoff(c, "Notes A");
    assert.ok(!c.w.docs.sugg || c.w.docs.sugg.items.length === 0, "fail closed");
    const d = box({ labels: { "Notes A": "write release notes" } });
    await handoff(d, "Notes A");
    assert.equal(d.w.docs.sugg.items.length, 1, "a clean generic label is counted");
  });

  test("the offer label: an injected answer is not stored or shown, no offer is made, and the cluster stays due for the next handoff", async () => {
    const b = box({ offerAnswer: JSON.stringify({ label: INJECTED, verdict: "agent", why: "Acme's contract needs its own tone." }) });
    for (const t of ["Notes A", "Notes B", "Notes C"]) await handoff(b, t, { brief: ACME });
    assert.equal(b.w.offerCalls.length, 1);
    assert.deepEqual(await offersOf(b), []);
    assert.ok(!everything(b).includes("acme"));
    b.w.offerAnswer = JSON.stringify({ label: "weekly release notes", verdict: "agent", why: "It needs its own tone." });
    await handoff(b, "Notes D", { brief: ACME });
    const [o] = await offersOf(b);
    assert.equal(o.label, "weekly release notes");
    assert.ok(!everything(b).includes("acme"));
  });

  test("an offer label with words that are neither common nor in the cluster's own labels, digits or an address is rejected", async () => {
    for (const label of ["quarterly zorblax report", "weekly release notes for 2026", "notes for jane.doe@acme.example", "weekly /home/jane notes"]) {
      const b = box({ offerAnswer: JSON.stringify({ label, verdict: "agent", why: "Own tone." }) });
      await three(b);
      assert.deepEqual(await offersOf(b), [], label);
    }
  });

  test("a 'why' that carries a brief-specific word, an address or a path is dropped; the offer is still made without it", async () => {
    for (const why of ["Acme's contract needs its own tone.", "Send it to jane.doe@acme.example.", "Files are in /home/jane/acme.", "Runs on billing.int.acme.lan."]) {
      const b = box({ offerAnswer: JSON.stringify({ label: "weekly release notes", verdict: "agent", why }) });
      for (const t of ["Notes A", "Notes B", "Notes C"]) await handoff(b, t, { brief: ACME });
      const [o] = await offersOf(b);
      assert.equal(o?.label, "weekly release notes", why);
      assert.equal(o.why, "", why);
      assert.ok(!everything(b).includes("acme"), why);
    }
    const ok = box({ offerAnswer: JSON.stringify({ label: "weekly release notes", verdict: "agent", why: "It needs its own tone and could run every week." }) });
    await three(ok);
    assert.equal((await offersOf(ok))[0].why, "It needs its own tone and could run every week.");
  });

  test("the offer label is screened by the outside check too", async () => {
    const b = box({ offerAnswer: JSON.stringify({ label: "weekly release notes", verdict: "agent", why: "Own tone." }) });
    b.w.screenBlocks = ["release notes"];
    await three(b);
    assert.deepEqual(await offersOf(b), []);
  });
});

describe("a damaged store fails closed (a missing file is a first use; a bad one is NOT an empty one)", () => {
  const DAMAGE = [
    ["the suppression file", "supp"],
    ["the offers and counter file", "sugg"],
  ];

  test("the measured bug: a kind the user dismissed is not offered again when the suppression file is truncated afterwards", async () => {
    const b = box();
    await three(b);
    const [o] = await offersOf(b);
    await b.engine.act({ id: o.id, action: "never" });
    assert.equal(b.w.docs.supp.entries.length, 1);
    for (let i = 0; i < 600; i++) {
      b.w.labels[`U${i}`] = `write ${letters(i)} report`;
      b.w.clock += 4 * 60_000;
      await handoff(b, `U${i}`);
    }
    b.w.clock += 100 * DAY;
    await b.engine.sweep();
    assert.ok(!b.w.docs.sugg.clusters["write release note"], "the dismissed cluster itself has aged out: only the suppression set still remembers it");
    b.w.damage.supp = true; // the file is cut short; reading it used to mean "nothing was ever dismissed"
    const offerCalls = b.w.offerCalls.length;
    for (const t of ["Release notes for z1", "Changelog for z2", "Release notes for z3"]) await handoff(b, t);
    b.w.damage.supp = false;
    assert.equal(b.w.offerCalls.length, offerCalls, "no new check call");
    assert.equal((await offersOf(b)).filter((x) => x.state === "pending").length, 0, "no new offer");
  });

  for (const [name, key] of DAMAGE) {
    test(`${name} damaged: nothing is counted, no label call is made, no offer, nothing is written`, async () => {
      const b = box();
      b.w.damage[key] = true;
      await three(b);
      assert.equal(b.w.labelCalls.length, 0, "not even a labelling call");
      assert.equal(b.w.offerCalls.length, 0);
      assert.deepEqual(b.w.saves, { sugg: 0, supp: 0 }, "a damaged file is never written over");
      b.w.damage[key] = false;
      assert.equal((await offersOf(b)).length, 0);
    });

    test(`${name} damaged: the problem is reported (named, no path)`, async () => {
      const b = box();
      b.w.damage[key] = true;
      await handoff(b, "Release notes for v1");
      await handoff(b, "Release notes for v2");
      const st = await b.engine.status();
      assert.equal(st.ok, false);
      assert.match(st.message, /paused|isn't|couldn't/i);
      assert.ok(!/[\\/]home|\.manta|\/x\//.test(st.message), "no path on a screen");
    });

    test(`${name} repaired: counting resumes and the problem goes away`, async () => {
      const b = box();
      b.w.damage[key] = true;
      await handoff(b, "Release notes for v1");
      assert.equal((await b.engine.status()).ok, false);
      b.w.damage[key] = false;
      assert.deepEqual(await b.engine.status(), { ok: true });
      await three(b);
      assert.equal((await offersOf(b)).length, 1);
    });
  }

  test("the offers file damaged: the read shows no offers (never guesses), answering and seeing are refused with a sentence, nothing is posted twice", async () => {
    const b = box();
    await three(b);
    const [o] = await offersOf(b);
    const saved = b.w.saves.sugg;
    b.w.damage.sugg = true;
    assert.deepEqual(await offersOf(b), []);
    const act = await b.engine.act({ id: o.id, action: "agent" });
    assert.equal(act.ok, false);
    assert.match(act.error, /\S/);
    assert.equal((await b.engine.seen({ id: o.id, sessionId: CHAT })).ok, false);
    await b.engine.sweep();
    await b.engine.recover({ boot: true });
    assert.equal(b.w.posted.length, 0);
    assert.equal(b.w.saves.sugg, saved, "nothing was written over the damaged file");
  });

  test("the suppression file damaged: Don't ask again (and a second Not now) is refused rather than reported as kept; the offer stays unanswered", async () => {
    const b = box();
    await three(b);
    const [o] = await offersOf(b);
    b.w.damage.supp = true;
    const r = await b.engine.act({ id: o.id, action: "never" });
    assert.equal(r.ok, false);
    b.w.damage.supp = false;
    assert.equal((await offersOf(b))[0].state, "pending");
    assert.equal(b.w.docs.supp, null, "nothing was written");
  });

  test("a file that is not a suggestions document (wrong shape, wrong version) is damaged too, not empty", async () => {
    for (const bad of [[], "text", 7, { version: 1, items: "x", clusters: {}, offers: [] }, { version: 1, items: [], clusters: [], offers: [] }, { version: 2, items: [], clusters: {}, offers: [] }, {}]) {
      const b = box();
      b.w.docs.sugg = bad;
      await three(b);
      assert.equal(b.w.labelCalls.length, 0, JSON.stringify(bad));
      assert.equal((await b.engine.status()).ok, false, JSON.stringify(bad));
      assert.equal(b.w.saves.sugg, 0, JSON.stringify(bad));
    }
    for (const bad of [[], "text", { version: 1, entries: "x" }, { version: 3, entries: [] }]) {
      const b = box();
      b.w.docs.supp = bad;
      await three(b);
      assert.equal(b.w.labelCalls.length, 0, JSON.stringify(bad));
      assert.equal((await b.engine.status()).ok, false, JSON.stringify(bad));
    }
  });

  // Paused means paused for EVERY entry point, whichever of the two files is the damaged one.
  for (const [name, key] of DAMAGE) {
    test(`an offer already exists and ${name} becomes damaged: list shows none, act posts nothing, seen writes nothing, recovery and sweep do nothing`, async () => {
      const b = box();
      await three(b);
      const [o] = await offersOf(b);
      const sPending = box({ sendHangs: true }); // an accepted offer whose message is still to be posted (crash before the post)
      await three(sPending);
      const [p] = await offersOf(sPending);
      void sPending.engine.act({ id: p.id, action: "agent" });
      await new Promise((r) => setTimeout(r, 5));
      sPending.w.sendHangs = false;
      assert.equal(sPending.w.docs.sugg.offers[0].accept.state, "posting");

      for (const x of [b, sPending]) {
        x.w.damage[key] = true;
        x.w.clock += 7 * DAY + 1000; // past the withdrawal age and every back-off: a sweep WOULD act on a healthy box
      }
      const before = JSON.stringify(b.w.docs.sugg);
      const beforeP = JSON.stringify(sPending.w.docs.sugg);
      const writes = { ...b.w.saves };
      const writesP = { ...sPending.w.saves };

      assert.deepEqual(await offersOf(b), [], "list returns none while paused");
      const boot = sPending.make(); // a restarted process: the first one is still stuck inside its (hung) post
      assert.deepEqual((await boot.list({ sessionId: CHAT })).offers, [], "also the one with a message to post");
      const act = await b.engine.act({ id: o.id, action: "agent" });
      assert.equal(act.ok, false);
      assert.equal(act.error, PAUSED_ERROR);
      assert.equal(b.w.posted.length, 0, "act posts nothing");
      assert.equal((await b.engine.act({ id: o.id, action: "later" })).error, PAUSED_ERROR);
      const seen = await b.engine.seen({ id: o.id, sessionId: CHAT });
      assert.deepEqual({ ok: seen.ok, error: seen.error }, { ok: false, error: PAUSED_ERROR });
      await b.engine.recover({ boot: true });
      await b.engine.sweep();
      await boot.recover({ boot: true });
      await boot.sweep();
      assert.equal(sPending.w.posted.length, 0, "recovery posts nothing");
      assert.deepEqual(b.w.saves, writes, "nothing written (no acknowledgement, no answer, no withdrawal)");
      assert.deepEqual(sPending.w.saves, writesP);
      assert.equal(b.w.docs.sugg && JSON.stringify(b.w.docs.sugg), before);
      assert.equal(JSON.stringify(sPending.w.docs.sugg), beforeP);
      assert.equal(b.w.pubs.filter((e) => e.kind === "agentSuggestion.resolved").length, 0, "no withdrawal announced");

      // repaired: everything resumes where it was, and the pending accept is posted exactly once
      for (const x of [b, sPending]) x.w.damage[key] = false;
      assert.equal((await offersOf(b)).length, 1);
      await boot.recover({ boot: true });
      assert.equal(sPending.w.posted.length, 1);
    });
  }

  test("a parsed-but-wrong-shape file is kept aside (once per damage, however many handoffs follow) and never written over", async () => {
    const b = box();
    b.w.docs.sugg = { version: 1, items: "x", clusters: {}, offers: [] };
    for (const t of ["Release notes for v1", "Release notes for v2", "Release notes for v3"]) await handoff(b, t);
    assert.deepEqual(b.w.asides, ["sugg"]);
    assert.equal(b.w.saves.sugg, 0);
  });

  test("a store that has never been written is a first use: counting starts and status is ok", async () => {
    const b = box();
    assert.deepEqual(await b.engine.status(), { ok: true });
    await three(b);
    assert.equal((await offersOf(b)).length, 1);
  });
});

describe("wiring on the box (existing boxes converge with no manual step)", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");

  test("index.mjs builds the engine on the Summary-model one-shot, hands it to the agents engine and the rpc channels, recovers at boot and sweeps every minute", () => {
    assert.match(index, /const agentSuggestions = createAgentSuggestions\(/);
    assert.match(index, /summaryModel\.resolveCheapWriter\(sessionId\)/);
    assert.match(index, /createAgentsEngine\(\{\s*suggestions: agentSuggestions,/);
    assert.match(index, /buildHandlers\(\{\s*usageCalibration,\s*agents: agentsEngine,\s*suggestions: agentSuggestions,/);
    assert.match(index, /screen: async \(text, sessionId\) => \(await researchEngine\.outsideCheck\(/, "labels are screened by the research layer's outside-query check");
    assert.match(index, /createSuggestionStore\(\{ path: statePath\([^)]*\) \}, "offers"\)/);
    assert.match(index, /createSuggestionStore\(\{ path: statePath\([^)]*\) \}, "dismissals"\)/);
    assert.match(index, /agentSuggestions\.recover\(\{ boot: true \}\)/);
    assert.match(index, /startPoller\(\(\) => agentSuggestions\.sweep\(\), \{ intervalMs: 60_000/);
  });

  test("the stores are created on first use under the agents folder, and the setting defaults to on when the key is absent", () => {
    assert.match(index, /statePath\("agents", "\.suggestions\.json"\)/);
    assert.match(index, /statePath\("agents", "\.suggestion-suppressions\.json"\)/);
    assert.match(index, /\?\.agentSuggestions !== false/);
  });
});
