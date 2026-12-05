import { useRequestRead } from "./client";
import type { RequestRead, RequestRow } from "./contracts";

/** The newest requests box-wide: the most one page may hold. Fleet reads them only to fold one outcome sentence per project; it never pages. */
export const FLEET_REQUESTS_LIMIT = 50;
/** `active` false (the Agents view): no read, no polling. */
export function useFleetRequests(active = true) {
  return useRequestRead<RequestRead>("requests:list", { projectSlug: null, limit: FLEET_REQUESTS_LIMIT }, active);
}

type FleetRequestRead = ReturnType<typeof useFleetRequests>;
/**
 * The rows Fleet may fold into an outcome sentence: only from a read that is complete and current. While loading, after a failed or
 * unsupported read, and after a refresh that failed (the client keeps the last rows, flagged stale), the page draws no outcome at all —
 * an older answer is not evidence of what happened (spec 2026-12-05-fleet-layout-and-chat-cleanup.md §4).
 */
export function currentFleetRequests(read: Pick<FleetRequestRead, "data" | "loading" | "error" | "stale" | "unsupported">): RequestRow[] {
  if (!read.data || read.loading || read.error || read.stale || read.unsupported) return [];
  return read.data.requests;
}
