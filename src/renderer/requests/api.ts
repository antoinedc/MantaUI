import { authHeaders, clientToken, serverBase } from "../api/httpApi";
import type { Capabilities, RequestRef, Resolved } from "./contracts";

const MESSAGES: Record<string, string> = {
  expired: "This version expired. The answer is still here",
  stopped: "This version is no longer available", missing: "This version is no longer available",
  not_found: "This version is no longer available",
  changed: "This version changed unexpectedly and wasn't opened",
  REVISION_CONFLICT: "A newer revision exists. Open the latest request",
  permission: "This action isn't allowed by the current permissions — continue in chat",
  START_UNKNOWN: "Couldn't confirm this started. Manta is checking; it hasn't started another",
  stale_cursor: "The report changed. Reloading its pages.",
};
export class RequestError extends Error {
  constructor(public code: string, message?: string) { super(MESSAGES[code] ?? message ?? "Couldn't complete this action. Try again"); }
}
export function requestError(e: unknown): string {
  return e instanceof RequestError ? e.message : "Couldn't complete this action. Try again";
}

/** Same authenticated /rpc transport as httpApi. Preserve class-1 codes (the
 * generic adapter discards them on HTTP errors); never log response/ticket URLs. */
export async function requestRpc<T>(channel: string, input: unknown): Promise<T> {
  return requestFetch<T>(`/rpc/${encodeURIComponent(channel)}`, { args: [input] });
}
async function requestFetch<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${serverBase()}${path}`, {
    method: "POST", headers: authHeaders(clientToken(), { "content-type": "application/json" }),
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000), redirect: "error",
  });
  const json = await res.json();
  const value = json.result ?? json;
  if (!res.ok || value.ok === false || json.error) {
    if (/unknown rpc channel/.test(String(json.error ?? ""))) throw new RequestError("unsupported", "Request tracking isn't supported by this box. Ordinary Fleet and chat are unchanged.");
    throw new RequestError(value.code ?? json.code ?? "unavailable");
  }
  if (value?.v !== 1) throw new RequestError("unsupported_version", "This box uses an unsupported request format.");
  return value as T;
}
export async function capabilities(): Promise<Capabilities> {
  try { return await requestRpc("requests:capabilities", {}); }
  catch (e) {
    if (e instanceof RequestError && e.code === "unsupported") return { v: 1, supported: false, enabled: false, features: { answers: false, delivery: false }, reason: e.message };
    throw e;
  }
}
export function resolveArtifact(request: RequestRef, requestRevision: number, receiptId: string, historical: boolean): Promise<Resolved> {
  return requestFetch(`/api/requests/${encodeURIComponent(request.requestId)}/artifacts/${encodeURIComponent(receiptId)}/resolve`, { projectSlug: request.projectSlug, requestRevision, ...(historical ? { historical: true } : {}) });
}
export function validatedViewerUrl(url: string, base = serverBase()): string {
  const parsed = new URL(url);
  const box = new URL(base);
  if (parsed.protocol !== "https:" || parsed.origin !== box.origin || parsed.username || parsed.password || parsed.search || parsed.hash || !/^\/api\/requests\/view\/[A-Za-z0-9_-]+$/.test(parsed.pathname)) {
    throw new RequestError("invalid_viewer", "Private interactive viewing requires a secure same-box viewer.");
  }
  return parsed.href;
}
