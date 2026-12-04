// projectIdentity.mjs — what the box's project/session reads (boxRead.mjs) and the control tools share:
// the stable error vocabulary and THE project identity surface.
//
// PROJECT IDENTITY — THE DURABLE KEY (docs/cto-implementation-map.md §4/§4.1,
// adopted per PR #1516's probe). A project IS a tmux session (name + resolved
// cwd, per tmux.mjs `listProjects`); its DURABLE key is a Manta-minted
// `projectId`, persisted ONCE on the `~/.manta/config.json` `projects[]`
// record — `{tmuxSession, defaultCwd, projectId, opencodeProjectId?}`. No
// opencode identifier may BE the key (opencode's `project.id` is
// repository-grained while a Manta project is checkout-grained; remote-less
// repos fork their id on delete+recreate). `opencodeProjectId` is a CACHE,
// never authoritative: on a mismatch with a live observation, ADOPT the new
// value — opencode has already migrated its sessions; Manta follows.
// The identity surface is ONE function — `resolveProjectIdentity` — the rules
// live there; `createProjectIdentityAdapter` is its single I/O wrapper (config
// records in, persist plan out). tmux session names are user-renameable: a
// rename REBINDS the existing record (keeps its minted key) under the settled
// §4.1 rule; what the rule cannot recover fails closed.

// ---------------------------------------------------------------------------
// Errors — stable code + retry-safety on every failure.
// ---------------------------------------------------------------------------

export function controlError(code, message, { retrySafe = false, details } = {}) {
  const error = new Error(message);
  error.code = code;
  error.retrySafe = retrySafe;
  if (details !== undefined) error.details = details;
  return error;
}

// Map a raw external (tmux/opencode) error to the stable code set. opencode
// errors carry `.status` when the HTTP call completed: a definitive 4xx is
// not retryable, everything else (5xx, network, unknown) is. Anything not
// carrying a recognizable caller-error shape becomes provider_unavailable.
// One mapper for every caller — never a second error-shaping implementation.
export function toControlError(error) {
  if (error && error.code && typeof error.retrySafe === "boolean") return error;
  const message = String(error?.message ?? error);
  const status = typeof error?.status === "number" ? error.status : null;
  const retrySafe = status === null || status >= 500 || status === 429;
  return controlError("provider_unavailable", message, { retrySafe });
}

export function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw controlError("unsupported", `${label} must be a non-empty string`);
  }
}

// ---------------------------------------------------------------------------
// Identity resolution — THE one place. Pure.
// ---------------------------------------------------------------------------

// A persisted identity record's checkout anchor is usable for rebind matching
// only when it names a SPECIFIC path — never "~" (a window-less session's
// listProjects fallback) or empty.
const UNBINDABLE_DIRS = new Set(["", "~"]);

function rebindAnchor(record) {
  const dir = record?.defaultCwd;
  return typeof dir === "string" && !UNBINDABLE_DIRS.has(dir) ? dir : null;
}

// Orphaned = its name matches no live session (a rename moved the session
// away from the name this record was keyed by).
function recordIsOrphaned(record, projects) {
  const name = record?.tmuxSession;
  return typeof name === "string" && name.length > 0 && !projects.some((p) => p?.tmuxSession === name);
}

// Repository-identity contradiction (§4.1 failure mode 4): the record's cached
// opencode project id and a LIVE observation for the same directory both exist
// and differ → the path now hosts a different repository (remote-less
// recreation forks the id [PROVEN]; a remote attach migrates it [PROVEN]).
// A rename plus an identity change observed together is unresolvable from
// Manta's signals — the rebind is REFUSED, not guessed.
function rebindContradicted(record, observedId) {
  return (
    typeof record?.opencodeProjectId === "string" &&
    record.opencodeProjectId.length > 0 &&
    typeof observedId === "string" &&
    observedId.length > 0 &&
    observedId !== record.opencodeProjectId
  );
}

// Directories the rebind gate could need an opencode project-id observation
// for: every orphaned record's anchor, plus every live session that matches no
// record (a first-sight mint may rebind from an orphan anchored there, or may
// stamp a fresh cache). Bounded; empty in steady state.
export function directoriesNeedingObservation(projects, records) {
  const list = Array.isArray(projects) ? projects : [];
  const recs = Array.isArray(records) ? records : [];
  const dirs = new Set();
  for (const r of recs) {
    const anchor = rebindAnchor(r);
    if (anchor && recordIsOrphaned(r, list)) dirs.add(anchor);
  }
  const named = new Set(recs.map((r) => r?.tmuxSession).filter((n) => typeof n === "string" && n.length > 0));
  for (const p of list) {
    const dir = typeof p?.defaultCwd === "string" ? p.defaultCwd : null;
    if (dir && !UNBINDABLE_DIRS.has(dir) && !named.has(p.tmuxSession)) dirs.add(dir);
  }
  return [...dirs];
}

// First-sight reconcile for a live project that matches NO record: rebind the
// unique orphaned record anchored at the same checkout (rename recognition,
// §4.1), else mint a new project. Appends to the persist plan.
function planAdoptOrMint(project, records, projects, identity, plan) {
  const dir = typeof project?.defaultCwd === "string" ? project.defaultCwd : null;
  const observed = dir != null ? identity.observed?.get(dir) ?? null : null;
  const orphans =
    dir == null
      ? []
      : records.filter((r) => rebindAnchor(r) === dir && recordIsOrphaned(r, projects));
  if (orphans.length === 1 && !rebindContradicted(orphans[0], observed)) {
    const orphan = orphans[0];
    const rebound = {
      ...orphan,
      tmuxSession: project.tmuxSession,
      defaultCwd: dir,
      ...(observed ? { opencodeProjectId: observed } : {}),
    };
    plan.upserts.push(rebound);
    plan.removes.push(orphan.tmuxSession);
    return { projectId: orphan.projectId, record: rebound };
  }
  const record = {
    tmuxSession: project.tmuxSession,
    defaultCwd: dir ?? "",
    projectId: identity.newId(),
    ...(observed ? { opencodeProjectId: observed } : {}),
  };
  plan.upserts.push(record);
  return { projectId: record.projectId, record };
}

// Refresh reconcile for a live project that DOES match a record by name:
// refresh the cwd cache, mint the id IN PLACE when the record predates the
// durable key (migration — never a new project), and ADOPT a mismatched
// opencode id cache (§4.1: "on mismatch, adopt the new value — Manta follows
// rather than fights").
function planRefresh(record, project, identity, plan) {
  const dir = typeof project?.defaultCwd === "string" ? project.defaultCwd : null;
  const changes = {};
  let changed = false;
  if (dir != null && dir !== record.defaultCwd) {
    changes.defaultCwd = dir;
    changed = true;
  }
  let projectId = record.projectId;
  if (typeof projectId !== "string" || projectId.length === 0) {
    projectId = identity.newId();
    changes.projectId = projectId;
    changed = true;
  }
  const observed = dir != null ? identity.observed?.get(dir) ?? null : null;
  if (observed && observed !== record.opencodeProjectId) {
    changes.opencodeProjectId = observed;
    changed = true;
  }
  if (!changed) return { projectId, record };
  const refreshed = { ...record, ...changes };
  plan.upserts.push(refreshed);
  return { projectId, record: refreshed };
}

/**
 * THE identity surface (§4.1). Resolves a target that is either a live tmux
 * session name or a Manta-minted durable `projectId`, and — when an identity
 * context is supplied — reconciles the config records against live state:
 * minting on first sight, migrating id-less records in place, rebinding
 * renamed records, and adopting moved caches. Pure: all I/O arrives via the
 * injected context.
 *
 *   identity = { records, observed?: Map<dir, opencodeProjectId|null>, newId }
 *
 * Returns `{ project }` unchanged for a bare call; with a context it returns
 * `{ project, projectId, record, changed, persistPlan }` where persistPlan is
 * `{ upserts: [record…], removes: [tmuxSession…] }`.
 *
 * Resolution order: exact live name → durable key / stale record name → the
 * historical case-insensitive guards → target_not_found. The rebind matcher
 * keys on the CHECKOUT DIRECTORY (the only signal a rename leaves behind) and
 * refuses on repository-identity contradiction — fail closed, never guessed.
 */
export function resolveProjectIdentity(projects, name, identity = null) {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw controlError("unsupported", "project must be a non-empty string");
  }
  const target = name.trim();
  const list = Array.isArray(projects) ? projects : [];
  const exact = list.filter((p) => p?.tmuxSession === target);
  if (exact.length === 1) {
    const project = exact[0];
    if (!identity) return { project };
    const plan = { upserts: [], removes: [] };
    const records = Array.isArray(identity.records) ? identity.records : [];
    const existing = records.find((r) => r?.tmuxSession === project.tmuxSession) ?? null;
    const reconciled = existing
      ? planRefresh(existing, project, identity, plan)
      : planAdoptOrMint(project, records, list, identity, plan);
    return {
      project,
      projectId: reconciled.projectId,
      record: reconciled.record,
      changed: plan.upserts.length > 0 || plan.removes.length > 0,
      persistPlan: plan,
    };
  }
  if (exact.length > 1) {
    throw controlError("target_ambiguous", `project "${target}" matches ${exact.length} live sessions`);
  }

  if (identity) {
    const plan = { upserts: [], removes: [] };
    const records = Array.isArray(identity.records) ? identity.records : [];
    // The durable key is authoritative: a projectId match wins over a stale
    // record-name match (legacy envelopes that still carry a tmux name).
    const byId = records.filter((r) => typeof r?.projectId === "string" && r.projectId === target);
    const candidates = byId.length > 0 ? byId : records.filter((r) => r?.tmuxSession === target);
    if (candidates.length === 1) {
      const record = candidates[0];
      // The record may still be live-claimed under its own name — the durable
      // key resolves straight to it (the common case; nothing to rebind).
      // planRefresh keeps this path's reconcile identical to a name match.
      const own = list.filter((p) => p?.tmuxSession === record.tmuxSession);
      if (own.length === 1) {
        const reconciled = planRefresh(record, own[0], identity, plan);
        return {
          project: own[0],
          projectId: reconciled.projectId,
          record: reconciled.record,
          changed: plan.upserts.length > 0 || plan.removes.length > 0,
          persistPlan: plan,
        };
      }
      // Orphaned: the rebind matcher. Unclaimed live sessions at the record's
      // checkout — a session that already carries its OWN record belongs to
      // that identity, never to this one.
      const anchor = rebindAnchor(record);
      // A CONTESTED anchor — more than one orphaned record anchored at the
      // same checkout — cannot tell which of them the renamed session was.
      // Whoever resolved first would silently win the checkout; that is a
      // guess, so fail closed instead (§4.1: the rename rule never guesses).
      const contested = records.filter((r) => r !== record && rebindAnchor(r) === anchor && recordIsOrphaned(r, list));
      if (contested.length > 0) {
        throw controlError(
          "target_ambiguous",
          `project "${target}" is keyed to checkout ${anchor}, where ${contested.length + 1} orphaned identity records ` +
            `anchor the same path (${[record.tmuxSession, ...contested.map((r) => r.tmuxSession)].map((n) => `"${n}"`).join(", ")}) — ` +
            `which of them renamed is not decidable; re-issue against the live session name`,
          { retrySafe: false, details: { storedCheckout: anchor } },
        );
      }
      const unclaimed = anchor
        ? list.filter(
            (p) =>
              p?.defaultCwd === anchor &&
              !records.some((r) => r?.tmuxSession === p.tmuxSession),
          )
        : [];
      if (unclaimed.length === 1) {
        const observed = identity.observed?.get(anchor) ?? null;
        if (rebindContradicted(record, observed)) {
          throw controlError(
            "target_not_found",
            `project "${target}" is keyed to checkout ${anchor}, but that path now hosts a different ` +
              `repository (cached ${record.opencodeProjectId}, observed ${observed}) — a rename observed ` +
              `together with a repository-identity change is not recoverable; re-issue against the live session`,
            { retrySafe: false, details: { storedCheckout: anchor, cachedRepositoryId: record.opencodeProjectId, observedRepositoryId: observed } },
          );
        }
        const rebound = {
          ...record,
          tmuxSession: unclaimed[0].tmuxSession,
          defaultCwd: anchor,
          ...(observed ? { opencodeProjectId: observed } : {}),
        };
        plan.upserts.push(rebound);
        plan.removes.push(record.tmuxSession);
        return {
          project: unclaimed[0],
          projectId: record.projectId,
          record: rebound,
          changed: true,
          persistPlan: plan,
        };
      }
      if (unclaimed.length === 0) {
        throw controlError(
          "target_not_found",
          `project "${target}" is keyed to checkout ${anchor ?? record?.defaultCwd ?? "?"}, which matches no ` +
            `live session (the checkout may have moved together with the rename, or the session is gone)`,
          { retrySafe: false, details: { storedCheckout: anchor } },
        );
      }
      throw controlError(
        "target_ambiguous",
        `project "${target}" is keyed to checkout ${anchor}, where ${unclaimed.length} live sessions now sit: ` +
          unclaimed.map((p) => `"${p.tmuxSession}"`).join(", ") + " — refusing to guess which one holds the key",
        { retrySafe: false, details: { storedCheckout: anchor } },
      );
    }
    if (candidates.length > 1) {
      throw controlError("target_ambiguous", `project key "${target}" matches ${candidates.length} identity records`);
    }
  }

  const ci = list.filter(
    (p) => typeof p?.tmuxSession === "string" && p.tmuxSession.toLowerCase() === target.toLowerCase(),
  );
  if (ci.length === 1) {
    throw controlError(
      "target_changed",
      `project "${target}" was renamed — its current name is "${ci[0].tmuxSession}" ` +
        `(fail closed; re-issue with the current name)`,
      { retrySafe: false, details: { currentName: ci[0].tmuxSession } },
    );
  }
  if (ci.length > 1) {
    throw controlError(
      "target_ambiguous",
      `project "${target}" case-insensitively matches ${ci.length} sessions: ` +
        ci.map((p) => `"${p.tmuxSession}"`).join(", "),
      { retrySafe: false },
    );
  }
  throw controlError(
    "target_not_found",
    `no project named "${target}" exists on this box (targets are never inferred ` +
      `from the current directory or the first project)`,
    { retrySafe: false },
  );
}

// Cache-adoption plan (§4.1): a live observation that differs from the
// record's cached opencode id is ADOPTED — opencode has already migrated its
// sessions; Manta follows rather than fights. Pure.
export function planCacheAdoption(record, observedOpencodeProjectId) {
  if (!record || typeof record.tmuxSession !== "string" || record.tmuxSession.length === 0) return null;
  if (typeof observedOpencodeProjectId !== "string" || observedOpencodeProjectId.length === 0) return null;
  if (observedOpencodeProjectId === record.opencodeProjectId) return null;
  return { upserts: [{ ...record, opencodeProjectId: observedOpencodeProjectId }], removes: [] };
}

// The single I/O wrapper around the identity surface. Loads the config
// records, observes what the rebind gate could need (bounded — usually zero
// directories), resolves, and persists the plan. `persist: false` (reads)
// resolves identically but writes nothing.
export function createProjectIdentityAdapter({ configGet, observeOpencodeProjectId, persistProjectIdentity, newId }) {
  return async function resolveProject(projects, target, { persist = true } = {}) {
    const cfg = await configGet();
    const records = Array.isArray(cfg?.projects) ? cfg.projects : [];
    const observed = new Map();
    for (const dir of directoriesNeedingObservation(projects, records)) {
      let value = null;
      try {
        value = await observeOpencodeProjectId(dir);
      } catch {
        value = null;
      }
      observed.set(dir, value);
    }
    const outcome = resolveProjectIdentity(projects, target, { records, observed, newId });
    if (persist && outcome.changed && outcome.persistPlan) {
      await persistProjectIdentity(outcome.persistPlan);
    }
    // Cache adoption for the RESOLVED project: the rebind gate observes only
    // orphan candidates, so a name-matched record's stale cache refreshes
    // here — one bounded read, persisted only on mismatch.
    if (persist && outcome.project && outcome.record) {
      const dir = outcome.project.defaultCwd;
      if (typeof dir === "string" && dir.length > 0) {
        let live = null;
        try {
          live = await observeOpencodeProjectId(dir);
        } catch {
          live = null;
        }
        const adoption = planCacheAdoption(outcome.record, live);
        if (adoption) await persistProjectIdentity(adoption);
      }
    }
    return outcome;
  };
}

// Production default observer: the read-only opencode DB lookup by directory.
// Null on any failure — an unobservable id never blocks or guesses. Exported
// so the work family composes the SAME default (one observer, one semantics).
export async function defaultObserveOpencodeProjectId(directory) {
  try {
    return await (await import("./opencodeDb.mjs")).lookupProjectIdByDirectory(directory);
  } catch {
    return null;
  }
}

