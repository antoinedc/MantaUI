import { useRequestRead } from "./client";
import type { RequestRead } from "./contracts";

/** The newest requests box-wide: the most one page may hold. Fleet reads them only to fold one outcome sentence per project; it never pages. */
export const FLEET_REQUESTS_LIMIT = 50;
/** `active` false (the Agents view): no read, no polling. */
export function useFleetRequests(active = true) {
  return useRequestRead<RequestRead>("requests:list", { projectSlug: null, limit: FLEET_REQUESTS_LIMIT }, active);
}
