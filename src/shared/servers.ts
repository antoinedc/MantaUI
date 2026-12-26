// The user's own servers (#486) as the app reads them: `servers:list`, `servers:addCommand`, `servers:remove` and the
// `servers.changed` hint (docs/reviews/2026-12-26-dev-brief-own-servers-pr3.md, step 0). The box's side is `src/server/ownServers.mjs`.

/** What a server is doing now; the first that applies, in this order. Only `ready` takes a new task. */
export type ServerState = "removing" | "unused" | "reconnecting" | "unreachable" | "updating" | "preparing" | "full" | "ready";

/** A code, never a sentence: the app words it. `update_failed` goes with `ready`; the others say why a server is `unused`. */
export type ServerReason = "clean_failed" | "not_isolated" | "low_disk" | "low_memory" | "starts_failed" | "update_failed";

export interface ServerRow {
  id: string;
  name: string;
  addedAt: number;
  /** Of the last join that finished (an Add command's `addId`). */
  addId: string | null;
  state: ServerState;
  reason?: ServerReason;
  /** Since when it has been out of contact. */
  since?: number;
  /** `unreachable`: when its running tasks are stopped and the chat is told. `starts_failed`: when it is tried again. */
  until?: number;
  /** Tasks running there. */
  running: number;
  /** Unknown numbers are `null`, never 0. */
  places: number | null;
  cpuPct: number | null;
  memUsedPct: number | null;
  diskFreeGb: number | null;
  /** The titles of tasks whose work is only on this server; `null`: the box can't tell now. */
  unsaved: string[] | null;
}

/** A join under way: the server has not yet called with what it was given. */
export interface ServerJoining {
  addId: string;
  name: string;
  /** A repair of a server already in the list. */
  again: boolean;
}

/** The box itself: always in the list, never added, never removed. */
export interface ServerBox {
  /** Its hostname. */
  name: string;
  /** Tasks running on the box itself, as counted against its limit (not those on servers or Freestyle). */
  running: number;
  places: number;
  /** Load ÷ cores, at most 100. The three readings are `null` when one can't be had or means nothing. */
  cpuPct: number | null;
  memUsedPct: number | null;
  /** The disk the tasks' folders are on: whole GB, rounded down. */
  diskFreeGb: number | null;
}

export interface ServersList {
  box: ServerBox;
  canAdd: boolean;
  /** Set when `canAdd` is false. */
  whyNot?: "macos" | "no_address";
  servers: ServerRow[];
  adding: ServerJoining[];
}

export interface ServersAddCommand {
  command: string;
  expiresAt: number;
  addId: string;
  /** The box's address only works inside a tailnet. */
  tailnetOnly: boolean;
}

export interface ServersRemoved {
  ok: true;
  /** Set when the box had no contact with the server: it cleans it by hand. */
  cleanupCommand?: string;
}

/** A call that failed: `message` is a sentence that is safe to show. */
export interface ServersError {
  ok: false;
  code: "no_address" | "not_found" | "reconnecting" | "failed";
  message: string;
}
