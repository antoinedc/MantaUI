// What the checker knows about one line (spec 2026-12-28-lines-sort-themselves §2.3, §2.6): the recorded facts and their hash, and the
// packet the model reads. `factsOf` calls no model and writes nothing.
import { createHash } from "node:crypto";
import { canonical } from "../../requests/delivery.mjs";
import { splitAttachedFiles } from "../../../shared/attachedFiles.mjs";
import { assistantEvents, isUserMessage, messageAttachments, messageText } from "../reader/packet.mjs";
import { isWaiting } from "../text.mjs";

const MESSAGES_MAX = 3000;
const REPLY_MAX = 2500;
export const FACTS_MAX = 8;
export const RULES_MAX = 8192;
const OTHERS_MAX = 40;
const LIVE = new Set(["queued", "running", "paused"]);
const INTO = { true: " into the default branch", false: " into another branch", null: "" };
const UNMERGED = " (it wrote a document that is not merged)";
const RUN_SQL = "SELECT job_id,title,status,result_text,code_version,directory,created_at,ended_at FROM item_run WHERE job_id=?";
const ITEM_SQL = "SELECT title,state_category,updated_at FROM item WHERE id=?";
// (the index is named: left to itself SQLite reads every item's state changes, 18 ms for each item of the line)
const ITEM_STATE_SQL = "SELECT data,at FROM item_event INDEXED BY item_event_item_kind WHERE item_id=? AND kind='state-set' AND at<=? ORDER BY seq DESC LIMIT 1";
const MERGE_SQL = "SELECT 1 AS x FROM ask_link WHERE kind='merge' AND ref>=? AND ref<? LIMIT 1";

export const lineFamily = (store, id) => [id, ...store.mergedInto(id).flatMap((a) => lineFamily(store, a.id))];

/**
 * @param {object} deps
 * @param {object} deps.handle  the request store's `trackerHandle()`
 * @param {ReturnType<import("../store.mjs").createAskStore>} deps.store
 * @param {() => Promise<object[]>} deps.runs  the run records
 * @param {(id: string) => Promise<object|null>} deps.card
 * @param {((project: string, versions: object[]) => Promise<boolean>) & {defaultBranch?: (directory: string) => Promise<string|null>}} deps.landed
 * @param {(project: string) => Promise<string|null>} deps.folderOf
 * @param {(receiptId: string) => string|null} [deps.deliveryOf]  a delivered file's name
 * @param {() => number} [deps.now]
 */
export function createFacts({ handle, store, runs, card, landed, folderOf, deliveryOf = () => null, now = Date.now }) {
  /** Has this merge gone into the default branch of its repository? Null: the record doesn't say, or the repository can't. */
  async function intoDefault({ base, project }, directory) {
    const where = directory ?? (await folderOf(project));
    const name = base && where ? await landed.defaultBranch?.(where) : null;
    return name ? name === base : null;
  }

  /** Does a merged version contain this earlier round? */
  async function contained(task, wholes) {
    for (const whole of wholes) if (await landed.holds?.(task.directory, whole, task.commit)) return true;
    return false;
  }

  /** Is what the line waits for over? A reference that ended, or the date (without one, the 7 days of `isWaiting`). */
  async function waitOver(a, jobs, at) {
    if (a.wait_until ? a.wait_until <= at : !isWaiting(a, at)) return true;
    const [kind, ref] = (a.wait_ref ?? "").split(/:(.*)/s);
    if (kind === "task") return !LIVE.has(jobs.get(ref)?.status ?? handle.get(RUN_SQL, ref)?.status);
    if (kind === "line") return store.survivor(ref)?.state !== "open";
    if (kind === "merge") return !!handle.get(MERGE_SQL, `${ref}@`, `${ref}A`);
    return false;
  }

  /**
   * The line as recorded now; `at` (the replay only): as it was at that time, without what isn't kept by time (waits and needs).
   * `facts` is plain data; `hash` covers it and no clock reading.
   */
  async function factsOf(askId, { at = null } = {}) {
    const a = store.ask(askId);
    if (!a) throw new Error(`there is no line ${askId}`);
    const until = at ?? Infinity;
    const family = lineFamily(store, askId);
    const links = family.flatMap((x) => store.linksOfAsk(x)).filter((l) => l.at <= until).sort((x, y) => x.at - y.at);
    const messages = family.flatMap((x) => store.messagesOf(x)).filter((m) => m.at <= until).sort((x, y) => x.at - y.at)
      .map((m) => ({ id: m.message_id, sessionId: m.session_id, at: m.at }));
    const jobs = new Map(((await runs()) ?? []).map((j) => [j.id, j]));

    const tasks = [];
    for (const l of links.filter((x) => x.kind === "run")) {
      const row = handle.get(RUN_SQL, l.ref);
      const job = jobs.get(l.ref);
      const over = !at || (!row && !job) || (row?.ended_at ?? Infinity) <= at;
      const superseded = over && !!job?.supersededBy;
      if (superseded && !row?.code_version) continue;
      tasks.push({
        ref: l.ref,
        title: row?.title ?? job?.name ?? "Task",
        status: at ? (over ? (row?.status ?? job?.status ?? "unknown") : "running") : (job?.status ?? row?.status ?? "unknown"),
        result: over ? (row?.result_text ?? null) : null,
        commit: over ? (row?.code_version ?? null) : null,
        directory: row?.directory ?? null,
        superseded,
        at: (over && row?.ended_at) || row?.created_at || l.at,
      });
    }

    const merges = [];
    for (const l of links.filter((x) => x.kind === "merge")) {
      const sha = l.ref.slice(l.ref.lastIndexOf("@") + 1);
      const directory = tasks.find((t) => t.commit === sha)?.directory;
      const wanted = JSON.parse(l.wanted ?? "{}");
      merges.push({ ref: l.ref, sha, branch: wanted.branch ?? null, into: await intoDefault(wanted, directory), at: l.at });
    }

    const committed = tasks.filter((t) => t.commit);
    const versions = committed.map((t) => ({ directory: t.directory, commitSha: t.commit }));
    const tips = new Map(); // each repository's default branch is read once
    const all = versions.length > 0 && (await landed(a.project_slug, versions, { tips }));
    for (const [i, t] of committed.entries()) {
      // A merge into the default branch counts before the box has fetched it.
      t.landed = all || merges.some((m) => m.into && m.sha === t.commit) || (await landed(a.project_slug, [versions[i]], { tips }));
    }
    const wholes = [...merges.filter((m) => m.into).map((m) => m.sha), ...committed.filter((t) => t.landed).map((t) => t.commit)];
    for (const t of committed) {
      t.missing = !t.landed && !(await contained(t, wholes));
      // A document beside merged work (a mockup, a review) doesn't keep the line open, but the model is told it isn't merged.
      t.document = t.missing && wholes.length > 0 && !!(await landed.onlyDocuments?.(t.directory, t.commit, tips));
      if (t.document) t.missing = false;
    }

    const cards = [];
    for (const l of links.filter((x) => x.kind === "card")) {
      const q = await card(l.ref);
      if (!q) continue;
      // answered, or over without an answer (dismissed, lapsed, withdrawn): one with neither time was not open at any moment
      const over = q.answeredAt ?? q.lapsedAt ?? null;
      const open = q.state === "open" || (at !== null && over > at);
      cards.push({ ref: l.ref, question: q.questions?.[0]?.question ?? "", state: open ? "open" : q.state, at: (!open && over) || l.at });
    }

    const items = links.filter((x) => x.kind === "item").flatMap((l) => {
      const i = handle.get(ITEM_SQL, l.ref);
      if (!i) return [];
      // a closed item's time is when it was closed: a later note moves `updated_at`
      const set = handle.get(ITEM_STATE_SQL, l.ref, at ?? Number.MAX_SAFE_INTEGER);
      const closed = !!set && JSON.parse(set.data).state === "done" && (!!at || i.state_category === "done");
      const state = closed ? "done" : i.state_category === "done" ? "open" : i.state_category;
      return [{ ref: l.ref, title: i.title, state, at: closed ? set.at : i.updated_at }];
    });
    const deliveries = links.filter((x) => x.kind === "delivery").map((l) => ({ ref: l.ref, name: deliveryOf(l.ref), at: l.at }));

    const said = (kind) => handle.all("SELECT data FROM ask_event WHERE ask_id=? AND kind=? AND at<=? ORDER BY at,rowid", askId, kind, until).map((r) => JSON.parse(r.data).to).at(-1);
    const facts = {
      id: askId,
      project: a.project_slug,
      title: at ? (said("title") ?? a.title) : a.title,
      opening: a.opening ?? null,
      now: at ? (said("now") || null) : a.now_text,
      needs: at ? null : a.needs_text,
      wait: at || !a.wait_text ? null : { text: a.wait_text, until: a.wait_until, ref: a.wait_ref ?? null, over: await waitOver(a, jobs, now()) },
      messages, tasks, cards, merges, items, deliveries,
    };
    return { facts, hash: hashOf(facts) };
  }

  return { factsOf };
}

export function hashOf(facts) {
  const plain = JSON.stringify(facts, (key, value) => (key === "at" || key === "directory" ? undefined : value));
  return createHash("sha256").update(canonical(JSON.parse(plain))).digest("hex");
}

/** The facts the model may name, newest kept, each with an id. `closing`: the kind that can end a line. */
export function namedFacts(facts) {
  const all = [
    ...facts.tasks.map((t) => ({ kind: "task", at: t.at, text: `task "${t.title}": ${t.status}${t.document ? UNMERGED : ""}${t.result ? `; it reported: ${t.result}` : ""}` })),
    ...facts.tasks.filter((t) => t.landed).map((t) => ({ kind: "landed", closing: true, code: true, at: t.at, text: `the change of "${t.title}" is in the default branch${t.result ? `: ${t.result}` : ""}` })),
    ...facts.merges.map((m) => ({ kind: "merge", closing: !!m.into, code: true, at: m.at, text: `pull request ${m.ref.split("@")[0]}${m.branch ? ` (branch "${m.branch}")` : ""} merged${INTO[String(m.into)]}` })),
    ...facts.items.map((i) => ({ kind: "item", closing: i.state === "done", at: i.at, text: `work item "${i.title}": ${i.state}` })),
    ...facts.deliveries.map((d) => ({ kind: "delivery", closing: true, at: d.at, text: `file delivered to the user${d.name ? `: ${d.name}` : ""}` })),
    ...facts.cards.map((c) => ({ kind: "card", at: c.at, text: `question to the user "${c.question}": ${c.state}` })),
  ];
  return all.sort((x, y) => x.at - y.at).slice(-FACTS_MAX).map((f, i) => ({ id: `f${i + 1}`, ...f }));
}

/** What was answered about a line: the reply to its newest message, or the conversation's newest reply. */
export async function replyText(listMessages, sessionID, messageID) {
  const all = await listMessages(sessionID, { limit: 80 });
  const from = messageID ? all.findIndex((m) => m.info.id === messageID) : -1;
  if (messageID && from < 0) return "";
  const rest = all.slice(from + 1);
  const end = messageID ? rest.findIndex(isUserMessage) : -1;
  const events = (end < 0 ? rest : rest.slice(0, end)).filter((m) => m.info.role === "assistant").flatMap(assistantEvents);
  return events.map((e) => (e.kind === "reply" ? e.text : `(${e.kind}: ${e.text})`)).join("\n");
}

/** A user's message as the checker reads it: what was typed, and the names of the files attached to it. */
export const wordsOf = (message) => ({ text: splitAttachedFiles(messageText(message)).text, files: messageAttachments(message).map((f) => f.name) });

/** The newest texts that fit, oldest first, and whether any words were left out to fit them. */
function newest(texts, max) {
  const messages = [];
  let left = max;
  let cut = false;
  for (const t of [...texts].reverse()) {
    cut ||= t.length > Math.max(left, 0);
    if (left <= 0) continue;
    messages.unshift(t.slice(0, left));
    left -= t.length;
  }
  return { messages, cut };
}

/**
 * @param {{facts: object, words: ({text: string, files: string[]}|null)[], reply: string, others: {ask: string, title: string}[], rules: string, today: string}} input
 *   `words`: the user's messages of the line, oldest first, null where one can't be read
 */
export function buildPacket({ facts, words, reply, others, rules, today }) {
  const read = words.filter(Boolean);
  const { messages, cut } = newest(read.map((w) => w.text), MESSAGES_MAX);
  return {
    title: facts.title, opening: facts.opening, now: facts.now, needs: facts.needs, wait: facts.wait,
    messages,
    cut,
    unreadable: words.length - read.length,
    files: read.flatMap((w) => w.files),
    reply: reply.slice(-REPLY_MAX),
    facts: namedFacts(facts),
    merges: facts.merges.map((m) => m.ref.split("@")[0]),
    tasks: facts.tasks.map((t) => ({ ref: t.ref, title: t.title, status: t.status, document: !!t.document })),
    others: others.slice(0, OTHERS_MAX),
    rules: rules.slice(0, RULES_MAX),
    today,
  };
}

export function renderPacket(p) {
  const or = (list) => (list.length ? list.join("\n") : "(none)");
  return [
    `# THE LINE\n${p.title}${p.opening ? `\nopened with: ${p.opening}` : ""}${p.now ? `\nnow: ${p.now}` : ""}${p.needs ? `\nneeded from the user: ${p.needs}` : ""}${p.wait ? `\nwaiting for: ${p.wait.text}${p.wait.over ? " (that is over or due)" : ""}` : ""}`,
    `# THE USER'S MESSAGES ABOUT IT, oldest first\n${or([
      ...p.messages.map((m) => `<message>\n${m}\n</message>`),
      ...(p.cut ? ["(some of the user's words were left out: too long)"] : []),
      ...(p.unreadable ? [`(messages of this line that can no longer be read: ${p.unreadable})`] : []),
      ...p.files.map((name) => `attached file: ${name}`),
    ])}`,
    `# THE LAST REPLY ABOUT IT\n${p.reply || "(none)"}`,
    `# FACTS\n${or(p.facts.map((f) => `${f.id} | ${f.text}`))}`,
    `# ITS TASKS (for waits_for)\n${or(p.tasks.map((t) => `${t.ref} | ${t.title} | ${t.status}${t.document ? UNMERGED : ""}`))}`,
    `# OTHER OPEN LINES\n${or(p.others.map((o) => `${o.ask} | ${o.title}`))}`,
    `# PROJECT RULES\n${p.rules || "(none)"}`,
    `# TODAY\n${p.today}`,
  ].join("\n\n");
}
