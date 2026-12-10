// grouping.mjs — the deterministic first cut of a conversation into topics (consolidated work, spec §7.3 step 4). Request records are grouped
// by facts alone; no model, no text reading, no names. Pure.
//
// Two requests are one piece of work when they share a commit, when one of them refers to the other's evidence, when an attempt of one took the
// other's evidence as input, when their jobs are one `continues` chain, or when their jobs ran on the same branch.

/** @typedef {{ id: string, title: string, sourceSession: string, sourceMessageId: string, createdAt: number, project: string|null,
 *   commits: string[], evidence: string[], refs: string[], inputs: string[], childSessions: string[] }} RequestFacts */

function unionFind(ids) {
  const parent = new Map(ids.map((i) => [i, i]));
  const find = (x) => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    for (let c = x; parent.get(c) !== r; ) {
      const next = parent.get(c);
      parent.set(c, r);
      c = next;
    }
    return r;
  };
  return { find, union: (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); } };
}

/**
 * @param {RequestFacts[]} requests
 * @param {Map<string, { id: string, continues?: string|null, rootJobId?: string|null, branch?: string|null }>} jobsByChild  child session id → its job record
 * @returns {{ requestIds: string[], why: string[] }[]}  groups, each ordered by request time then id; the groups ordered by their first request
 */
export function groupRequests(requests, jobsByChild = new Map()) {
  const list = [...requests].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const uf = unionFind(list.map((r) => r.id));
  const why = new Map(); // request id → reasons it was joined
  const note = (a, b, reason) => {
    for (const id of [a, b]) why.set(id, [...new Set([...(why.get(id) ?? []), reason])]);
  };
  const join = (a, b, reason) => {
    if (a === b) return;
    uf.union(a, b);
    note(a, b, reason);
  };
  const ownerOfEvidence = new Map();
  const byCommit = new Map();
  const byBranch = new Map();
  const byJob = new Map();
  const byRoot = new Map();
  for (const r of list) {
    for (const e of r.evidence) ownerOfEvidence.set(e, r.id);
    for (const c of r.commits) byCommit.set(c, [...(byCommit.get(c) ?? []), r.id]);
  }
  const first = (map, key, id, reason) => {
    const seen = map.get(key);
    if (seen === undefined) map.set(key, id);
    else join(seen, id, reason);
  };
  for (const [, owners] of byCommit) for (const o of owners.slice(1)) join(owners[0], o, "commit");
  for (const r of list) {
    for (const e of [...r.refs, ...r.inputs]) {
      const owner = ownerOfEvidence.get(e);
      if (owner) join(r.id, owner, r.refs.includes(e) ? "evidence" : "attempt input");
    }
    for (const child of r.childSessions) {
      const job = jobsByChild.get(child);
      if (!job) continue;
      byJob.set(job.id, r.id);
      if (job.branch) first(byBranch, job.branch, r.id, "branch");
      if (job.rootJobId) first(byRoot, job.rootJobId, r.id, "continues");
    }
  }
  for (const r of list) {
    for (const child of r.childSessions) {
      const prior = jobsByChild.get(child)?.continues;
      if (prior && byJob.has(prior)) join(r.id, byJob.get(prior), "continues");
    }
  }
  const groups = new Map();
  for (const r of list) {
    const root = uf.find(r.id);
    const g = groups.get(root) ?? { requestIds: [], why: new Set() };
    g.requestIds.push(r.id);
    for (const w of why.get(r.id) ?? []) g.why.add(w);
    groups.set(root, g);
  }
  return [...groups.values()].map((g) => ({ requestIds: g.requestIds, why: [...g.why].sort() })).sort((a, b) => {
    const ra = list.findIndex((r) => r.id === a.requestIds[0]);
    const rb = list.findIndex((r) => r.id === b.requestIds[0]);
    return ra - rb;
  });
}

/**
 * Give every human message of a conversation to a candidate group. A message that is the source of one of a group's requests belongs to that
 * group; any other message follows the latest group that had started by then; a message before the first group starts is `null` (no group).
 *
 * @param {{ requestIds: string[] }[]} groups
 * @param {Map<string, RequestFacts>} requestsById
 * @param {{ id: string, at: number }[]} humans  oldest first
 * @returns {{ assignment: Map<string, number|null>, starts: (number|null)[] }}  message id → group index; `starts[i]` the time group i began (null: none of its source messages is in this list)
 */
export function assignMessages(groups, requestsById, humans) {
  const sourceGroup = new Map();
  groups.forEach((g, i) => g.requestIds.forEach((id) => sourceGroup.set(requestsById.get(id)?.sourceMessageId, i)));
  const atOf = new Map(humans.map((h) => [h.id, h.at]));
  const starts = groups.map((g) => {
    const times = g.requestIds.map((id) => atOf.get(requestsById.get(id)?.sourceMessageId)).filter((t) => Number.isFinite(t));
    return times.length ? Math.min(...times) : null;
  });
  const order = starts.map((t, i) => ({ t, i })).filter((x) => x.t !== null).sort((a, b) => a.t - b.t || a.i - b.i);
  const assignment = new Map();
  for (const h of humans) {
    if (sourceGroup.has(h.id)) {
      assignment.set(h.id, sourceGroup.get(h.id));
      continue;
    }
    let pick = null;
    for (const x of order) {
      if (x.t <= h.at) pick = x.i;
      else break;
    }
    assignment.set(h.id, pick);
  }
  return { assignment, starts };
}
