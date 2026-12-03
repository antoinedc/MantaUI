import { useCallback, useMemo, useSyncExternalStore } from "react";
import { capabilities, requestRpc, RequestError } from "./api";
import { RequestReadFence } from "./readFence";
import type { Capabilities, ReadMeta, RequestRead, RequestRow } from "./contracts";
import { clientToken, serverBase } from "../api/httpApi";
import { useStore } from "../store";

type State<T> = { data: T | null; loading: boolean; error: boolean; stale: boolean; unsupported: boolean };
type Query = { channel: string; input: unknown; state: State<unknown>; listeners: Set<() => void>; serial: number; pages: number };
const fence = new RequestReadFence();
const queries = new Map<string, Query>();
let box = "";
let capabilitiesPromise: Promise<Capabilities> | null = null;
let caps: Capabilities | null = null;
let stop: (() => void) | null = null;
let consumers = 0;
const EMPTY: State<never> = { data: null, loading: false, error: false, stale: false, unsupported: false };
const changed = (q: Query) => q.listeners.forEach((f) => f());

function identity() {
  // Used only in memory to fence auth/box changes; never rendered or logged.
  let next: string;
  try { next = `${serverBase()}|${clientToken() ?? ""}`; } catch { next = "unconfigured"; }
  if (box !== next) {
    box = next; fence.resetBox(); caps = null; capabilitiesPromise = null;
    for (const q of queries.values()) { q.serial++; q.pages = 1; q.state = { ...EMPTY, loading: true }; }
  }
}
async function getCapabilities() {
  if (!capabilitiesPromise) {
    const generation = fence.generation;
    capabilitiesPromise = capabilities().then((c) => { if (generation === fence.generation) caps = c; return c; }).catch((e) => { if (generation === fence.generation) capabilitiesPromise = null; throw e; });
  }
  return capabilitiesPromise;
}
export function requestCapabilities() { return caps; }
export function queryKey(channel: string, input: unknown) { return `${channel}:${JSON.stringify(input)}`; }
function query(channel: string, input: unknown) {
  const key = queryKey(channel, input);
  let q = queries.get(key);
  if (!q) { q = { channel, input, listeners: new Set(), serial: 0, pages: 1, state: { ...EMPTY, loading: true } }; queries.set(key, q); }
  return q;
}
async function load(q: Query) {
  identity();
  if (box === "unconfigured") { q.state = { ...EMPTY, unsupported: true }; changed(q); return; }
  const generation = fence.generation, serial = ++q.serial;
  try {
    const c = await getCapabilities();
    if (generation !== fence.generation || serial !== q.serial) return;
    if (!c.supported || !c.features.answers) { q.state = { ...EMPTY, unsupported: true }; changed(q); return; }
    let data = await requestRpc<ReadMeta & { requests?: RequestRow[]; request?: RequestRow }>(q.channel, q.input);
    // Rebuild every page the user opened against the new head's pinned cursor.
    // Commit once, so a hint never removes page-two rows or closes their Details.
    if (data.requests) {
      let joined = data as RequestRead;
      for (let i = 1; i < q.pages && joined.nextCursor; i++) {
        const page = await requestRpc<RequestRead>(q.channel, { ...(q.input as object), cursor: joined.nextCursor, limit: 20 });
        if (generation !== fence.generation || serial !== q.serial) return;
        if (page.projectionRevision !== joined.projectionRevision) throw new RequestError("stale_cursor");
        joined = { ...page, requests: [...joined.requests, ...page.requests] };
      }
      data = joined;
    }
    if (generation !== fence.generation || serial !== q.serial) return;
    if (!fence.accept(generation, data.projectionRevision) || !fence.acceptRows(data.requests ?? (data.request ? [data.request] : []))) {
      q.state = { ...q.state, loading: false, stale: !!q.state.data, error: !q.state.data };
    } else {
      q.state = { ...EMPTY, data };
    }
  } catch (e) {
    if (generation !== fence.generation || serial !== q.serial) return;
    if (q.channel === "requests:conversation" && e instanceof RequestError && e.code === "not_enrolled") {
      q.state = { ...EMPTY }; changed(q); return;
    }
    q.state = { ...q.state, loading: false, error: !q.state.data, stale: !!q.state.data, unsupported: e instanceof RequestError && e.code === "unsupported" };
  }
  changed(q);
}
async function loadMore(q: Query): Promise<void> {
  const before = q.state.data as RequestRead | null;
  if (!before?.requests || !before.nextCursor) return;
  const serial = q.serial;
  const next = await fencedRead<RequestRead>(q.channel, { ...(q.input as object), cursor: before.nextCursor, limit: 20 });
  if (serial !== q.serial || before !== q.state.data || next.projectionRevision !== before.projectionRevision) throw new RequestError("stale_cursor");
  q.pages++;
  q.state = { ...EMPTY, data: { ...next, requests: [...before.requests, ...next.requests] } };
  changed(q);
}
/** One connection/watermark fence for Fleet, chat, detail and paged journals. */
export async function fencedRead<T extends ReadMeta>(channel: string, input: unknown): Promise<T> {
  const generation = fence.generation;
  const result = await requestRpc<T>(channel, input);
  if (!fence.accept(generation, result.projectionRevision)) throw new RequestError("stale_cursor");
  return result;
}
export function refreshRequests(reconnect = false) {
  identity();
  if (reconnect) { fence.reconnect(); capabilitiesPromise = null; }
  for (const q of queries.values()) if (q.listeners.size) { void load(q); }
}
function start() {
  if (stop) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const hint = () => { if (!timer) timer = setTimeout(() => { timer = null; refreshRequests(); }, 1000); };
  const offs = [window.api?.onAgentFleet?.(hint), window.api?.onStreamEvent?.((ev) => { if (ev.sub === "resync") refreshRequests(true); })];
  const offConnection = useStore.subscribe((state, previous) => {
    if (state.runEpoch.connGen !== previous.runEpoch.connGen) refreshRequests(true);
  });
  const active = () => { if (document.visibilityState !== "hidden") refreshRequests(); };
  window.addEventListener("focus", active); document.addEventListener("visibilitychange", active);
  const backstop = setInterval(active, 30000);
  stop = () => {
    offs.forEach((off) => off?.()); offConnection(); if (timer) clearTimeout(timer); clearInterval(backstop);
    window.removeEventListener("focus", active); document.removeEventListener("visibilitychange", active); stop = null;
  };
}
export function useRequestRead<T>(channel: string, input: unknown, active = true) {
  identity();
  const q = query(channel, input);
  const subscribe = useCallback((listener: () => void) => {
    if (!active) return () => {};
    // Subscribe before any read or catch-up, including the first capability probe.
    const first = q.listeners.size === 0;
    q.listeners.add(listener); consumers++; start(); if (first) void load(q);
    return () => { q.listeners.delete(listener); consumers--; if (!consumers) stop?.(); };
  }, [q, active]);
  const snapshot = useSyncExternalStore(subscribe, () => q.state as State<T>);
  const c = caps;
  return useMemo(() => ({ ...snapshot, reload: () => load(q), loadMore: () => loadMore(q), capabilities: c }), [snapshot, q, c]);
}
