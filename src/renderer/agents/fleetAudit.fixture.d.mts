import type { FleetTasks, NeedsYou } from "../../shared/types";
import type { Capabilities, RequestRead, RequestRow } from "../requests/contracts";

export const AUDIT_NOW: number;
export const AUDIT_SCOPES: string[];
export const HISTORICAL_MARKER: string;
export const AUDIT_DECISIONS: { alder: string; birch: string };
export const AUDIT_CAPABILITIES: Capabilities;
export function auditTasks(now?: number): FleetTasks;
export function auditNeeds(now?: number): NeedsYou;
export function auditRequests(options?: { requests?: number; now?: number }): RequestRow[];
export function auditRequestRead(rows: RequestRow[], options?: { limit?: number; now?: number }): RequestRead;
