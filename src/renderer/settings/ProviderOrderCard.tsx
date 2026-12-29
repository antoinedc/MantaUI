// ===== Settings → Background work: "Provider order" and "Which model does what" (spec 2026-12-29-no-auto-model §5) =====
//
// The order Manta's own jobs try providers in, and (read-only) the model each kind of job gets from it. Design:
// docs/screens/provider-order/design.md. Wired to `providers:order-list|save`; the box works out the models. A move saves the whole
// list at once, as Research sources does, and every press reports its outcome. The budget below is its own card and loads on its own;
// it is passed in because this section decides its heading (none on an older box) and hides it when no provider is connected.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { HiddenWorkRow, ProviderOrderList, ProviderOrderRow } from "../../shared/types";
import { providerStateLabel } from "../../shared/providerHealthLabel.mjs";
import { Button } from "../Button";
import { IconButton } from "../IconButton";
import { formatWindowReset, isUnknownChannelError } from "../chatUtils";
import { BACKGROUND_WORK_ANCHOR_ID } from "../useBackgroundStatus";
import { StatePill, type PillTone } from "../work/settingsParts";
import { GroupCard } from "./GroupCard";
import { moveAnnouncement, moveSource, saveFailure } from "./researchSourcesView";

const WHAT = "the new order";
const NO_ANSWER = "Couldn't load your providers: the box didn't answer.";
const NONE = "No model providers are connected yet. The order, the models and the budget appear here once you connect one under Accounts.";
const STALE = "Not saved: the providers changed since you opened this. This is the current list; make your change again.";
const STALE_UNREAD = "Not saved: the providers changed since you opened this, and the current list couldn't be read. Reopen this page to see it.";
const UNREAD = "Saved, but the models below couldn't be read again. They update when you reopen this page.";

// the design's second-line and explanation text
const HELP = "wm-help text-text-faint";

type Load = { kind: "loading" } | { kind: "older" } | { kind: "error"; message: string } | { kind: "ok" };
type Notice = { tone: "ok" | "error"; text: string } | null;

/** Read the box's list, sorted into what the page does with it. */
async function readList(): Promise<{ kind: "ok"; list: ProviderOrderList } | { kind: "older" } | { kind: "error"; message: string }> {
  try {
    const list = await window.api.providersOrderList();
    if (!list || !Array.isArray(list.providers)) return { kind: "older" };
    return list.error ? { kind: "error", message: list.error } : { kind: "ok", list };
  } catch (e) {
    return isUnknownChannelError(String((e as Error)?.message ?? e)) ? { kind: "older" } : { kind: "error", message: NO_ANSWER };
  }
}

// ---------- the words ----------

const BILLING: Record<ProviderOrderRow["billing"], string> = { subscription: "Subscription", "pay-per-token": "Pay per token", unknown: "" };

/** A provider that is skipped: what is wrong (the pill) and what ends the skip. */
function skipped(p: ProviderOrderRow): { tone: PillTone; words: string; until: string } | null {
  switch (p.state) {
    case "ready":
      return null;
    case "at-limit": {
      const reset = formatWindowReset(p.resetsAt, Date.now());
      return { tone: "warn", words: reset ? `Plan limit used up · ${reset}` : "Plan limit used up", until: reset ? "skipped until then" : "skipped until it resets" };
    }
    case "signed-out":
      return { tone: "danger", words: providerStateLabel("unauthorized")!, until: "skipped until you sign in again under Accounts" };
    case "no-credit":
      return { tone: "danger", words: providerStateLabel("out-of-credit")!, until: "skipped until you add credit" };
    case "unavailable":
      return { tone: "danger", words: providerStateLabel("failing")!, until: "skipped until it answers" };
    case "no-model":
      return { tone: "quiet", words: "No models to use", until: "skipped until one is ticked as Sub under Models" };
  }
}

const joined = (names: string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/** The reasons a job names a passed-over provider for, after "comes first but has". */
const PASSED_OVER = [
  ["not-strong-enough", "no model strong enough."],
  ["only-stronger", "only stronger models than this work needs."],
  ["context", "no model that can read enough at once."],
] as const;

type HeldBy = "at-limit" | "down";
/** What stops a provider's own model for this work while the provider itself works: its row then says nothing, so the job does. */
function heldBy(w: HiddenWorkRow, p: ProviderOrderRow): HeldBy | null {
  const reason = p.state === "ready" ? w.passedOver.find((o) => o.providerID === p.id)?.reason : undefined;
  if (reason === "at-limit") return "at-limit";
  return reason === "unavailable" || reason === "signed-out" || reason === "no-credit" ? "down" : null;
}
const heldWords = (by: HeldBy, many: boolean): string =>
  by === "at-limit" ? (many ? "are at their limit" : "is at its limit") : `${many ? "aren't" : "isn't"} available right now`;

/** Why this kind of work gets this model (or none), or "" when the first provider simply does it. */
function why(w: HiddenWorkRow, providers: ProviderOrderRow[]): string {
  if (!w.model) {
    const ready = providers.filter((p) => p.state === "ready");
    if (ready.length === 0) return "Every provider above is skipped right now. Manta doesn't do this until one is back.";
    const held = ready.flatMap((p) => {
      const by = heldBy(w, p);
      return by ? [`${p.name}'s model for this work ${heldWords(by, false)}.`] : [];
    });
    if (held.length > 0) {
      const others = held.length < providers.length ? " No other provider has one it can use now." : "";
      return `${held.join(" ")}${others} Manta doesn't do this until one is back.`;
    }
    const tooShort = ready.every((p) => w.passedOver.some((o) => o.providerID === p.id && o.reason === "context"));
    return `None of the providers it can use now has ${tooShort ? "a model that can read enough at once" : "a strong enough model"}. Manta doesn't do this until one has.`;
  }
  if (w.weaker) return "A lighter model than this work normally gets. No provider has a stronger one it can use now.";
  const lacking = PASSED_OVER.flatMap(([reason, rest]) => {
    const names = w.passedOver.filter((o) => o.reason === reason).map((o) => providers.find((p) => p.id === o.providerID)?.name ?? o.providerID);
    if (names.length === 0) return [];
    const many = names.length > 1;
    // "only-stronger" reads "only has", not "has only"
    const tail = reason === "only-stronger" ? `only ${many ? "have" : "has"} ${rest.slice("only ".length)}` : `${many ? "have" : "has"} ${rest}`;
    return [`${joined(names)} ${many ? "come" : "comes"} first but ${tail}`];
  });
  const held = (["at-limit", "down"] as const).flatMap((by) => {
    const names = providers.filter((p) => heldBy(w, p) === by).map((p) => p.name);
    if (names.length === 0) return [];
    const many = names.length > 1;
    return [`${joined(names)} ${many ? "come first but their models" : "comes first but its model"} for this work ${heldWords(by, many)}.`];
  });
  return [...lacking, ...held].join(" ");
}

const STRONGEST_FIRST: Record<HiddenWorkRow["strength"], number> = { strong: 0, standard: 1, light: 2 };

/** The work rows as drawn: one entry per model and reason, the jobs needing the strongest model first. */
function grouped(work: HiddenWorkRow[], providers: ProviderOrderRow[]) {
  const groups = new Map<string, { model: HiddenWorkRow["model"]; why: string; jobs: HiddenWorkRow[] }>();
  for (const w of [...work].sort((a, b) => STRONGEST_FIRST[a.strength] - STRONGEST_FIRST[b.strength])) {
    const reason = why(w, providers);
    const key = JSON.stringify([w.model?.key ?? null, w.weaker === true, reason]);
    const group = groups.get(key) ?? { model: w.model, why: reason, jobs: [] };
    group.jobs.push(w);
    groups.set(key, group);
  }
  return [...groups];
}

// ---------- the section ----------

export function ProviderOrderCard({ budget }: { budget: ReactNode }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [data, setData] = useState<ProviderOrderList | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [announce, setAnnounce] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  // only the latest read is shown: an earlier one must not undo a move made since
  const reads = useRef(0);
  const refocus = useRef<{ id: string; dir: "up" | "down" } | null>(null);
  const listEl = useRef<HTMLOListElement>(null);

  /** Read and show. False when the list couldn't be shown; `quiet` then leaves what is on screen for the caller to explain. */
  const refresh = useCallback(async (quiet = false): Promise<boolean> => {
    const seq = ++reads.current;
    const r = await readList();
    if (seq !== reads.current) return true;
    if (r.kind === "ok") {
      setData(r.list);
      setLoad({ kind: "ok" });
      return true;
    }
    if (!quiet) setLoad(r);
    return false;
  }, []);
  const reload = () => {
    setLoad({ kind: "loading" });
    void refresh();
  };
  useEffect(() => {
    void refresh();
    // the box says its models or providers changed (also from another device); our own save reads again by itself
    return window.api.onModelsUpdated?.(() => {
      if (!saving.current) void refresh();
    });
  }, [refresh]);

  // A link to the budget focused its heading before these groups arrived above it: keep it in view.
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (load.kind !== "loading" && at?.id === BACKGROUND_WORK_ANCHOR_ID) at.scrollIntoView?.({ block: "start" });
  }, [load.kind]);

  // after a move, focus stays with the provider: on the arrow pressed, or the other one at an end of the list
  useLayoutEffect(() => {
    const r = refocus.current;
    if (busy || !r) return; // disabled arrows can't take focus yet
    refocus.current = null;
    const li = [...(listEl.current?.querySelectorAll<HTMLElement>("li[data-id]") ?? [])].find((el) => el.dataset.id === r.id);
    const same = li?.querySelector<HTMLButtonElement>(`.manta-order-move-${r.dir}`);
    const other = li?.querySelector<HTMLButtonElement>(`.manta-order-move-${r.dir === "up" ? "down" : "up"}`);
    (same && !same.disabled ? same : other)?.focus({ preventScroll: true });
    li?.scrollIntoView?.({ block: "nearest" });
  }, [data, busy]);

  const move = async (p: ProviderOrderRow, dir: -1 | 1) => {
    if (saving.current || !data) return;
    const next = moveSource(data.providers, p.id, dir);
    if (!next) return;
    const before = data;
    saving.current = true;
    reads.current++;
    refocus.current = { id: p.id, dir: dir === -1 ? "up" : "down" };
    setBusy(true);
    setNotice(null);
    setAnnounce("");
    setData({ ...before, providers: next });
    const failed = (text: string) => {
      setData(before);
      setNotice({ tone: "error", text });
    };
    try {
      const r = await window.api.providersOrderSave({ order: next.map((x) => x.id), ...(before.version ? { version: before.version } : {}) });
      if (r?.ok) {
        setData({ ...before, providers: next, custom: true, version: r.version });
        setAnnounce(moveAnnouncement(p.name, next.findIndex((x) => x.id === p.id) + 1, next.length));
        setNotice((await refresh(true)) ? { tone: "ok", text: "Saved" } : { tone: "error", text: UNREAD });
      } else if (r && !r.ok && r.stale) {
        setData(before);
        setNotice({ tone: "error", text: (await refresh(true)) ? STALE : STALE_UNREAD });
      } else {
        // the box's sentence ends in a full stop; saveFailure adds its own
        failed(saveFailure(WHAT, r && !r.ok ? r.error.replace(/\.$/, "") : undefined));
      }
    } catch {
      failed(saveFailure(WHAT, undefined));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  // ---- render ----
  const none = load.kind === "ok" && data?.providers.length === 0;
  const budgetGroup = none ? null : (
    <GroupCard key="budget" title={load.kind === "older" ? undefined : "Budget"}>
      {budget}
    </GroupCard>
  );

  let groups: ReactNode = null;
  if (load.kind === "loading") {
    groups = (
      <GroupCard key="order" title="Provider order">
        <div aria-busy="true" data-testid="provider-order-loading" className="flex flex-col gap-4">
          <span className="sr-only">Loading providers</span>
          {["w-32", "w-24", "w-36"].map((w) => (
            <span key={w} aria-hidden="true" className={`h-2 ${w} rounded-xs bg-fill-active motion-safe:animate-pulse`} />
          ))}
        </div>
      </GroupCard>
    );
  } else if (load.kind === "error") {
    groups = (
      <GroupCard key="order" title="Provider order">
        <div role="alert" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[13.5px] text-danger">
          <span className="min-w-0 break-words">{load.message}</span>
          <Button tone="default" onClick={reload}>
            Try again
          </Button>
        </div>
      </GroupCard>
    );
  } else if (none) {
    groups = (
      <GroupCard key="order">
        <p className={HELP}>{NONE}</p>
      </GroupCard>
    );
  } else if (load.kind === "ok" && data) {
    const { providers, work, custom } = data;
    groups = [
      <GroupCard key="order" title="Provider order">
        <div className="grid gap-1">
          <p className={`m-0 max-w-[68ch] ${HELP}`}>
            For each job, Manta uses the first provider in your list with a model of the right size. If none has one, it uses the next stronger model available.
          </p>
          <p className="m-0 max-w-[68ch] text-[13.5px] text-text">Your chats, tasks, agents and routines keep their own model, whatever the order.</p>
        </div>
        <ol ref={listEl} className="wm-order m-0" aria-label="Provider order" aria-busy={busy || undefined}>
          {providers.map((p, i) => {
            const skip = skipped(p);
            const second = [BILLING[p.billing], skip?.until].filter(Boolean).join(" · ");
            return (
              <li key={p.id} data-id={p.id} className="grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-x-3">
                <span data-testid="provider-position" className="text-center font-mono text-meta text-text-faint">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words font-semibold">
                    <span className="min-w-0 break-words">{p.name}</span>
                    {skip && <StatePill tone={skip.tone}>{skip.words}</StatePill>}
                  </div>
                  {second && <p className={`m-0 ${HELP}`}>{second}</p>}
                </div>
                {providers.length > 1 && (
                  <div className="flex gap-1 [&_button:disabled]:opacity-40">
                    <IconButton label={`Move ${p.name} up`} icon={<ArrowUp />} disabled={busy || i === 0} onClick={() => void move(p, -1)} hook="manta-order-move-up" />
                    <IconButton label={`Move ${p.name} down`} icon={<ArrowDown />} disabled={busy || i === providers.length - 1} onClick={() => void move(p, 1)} hook="manta-order-move-down" />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        <div>
          <p role="status" data-testid="provider-order-notice" data-tone={notice?.tone} className={`wm-help m-0 ${notice?.tone === "error" ? "text-danger" : "text-ok"}`}>
            {notice?.text}
          </p>
          <p className={`m-0 ${HELP}`}>
            {providers.length === 1
              ? "Only one provider is connected, so there is nothing to put in order."
              : custom
                ? "A provider you connect later joins at the end."
                : "You haven't changed the order yet, so subscriptions come first."}
          </p>
          <p role="status" data-testid="provider-order-announce" className="sr-only">
            {announce}
          </p>
        </div>
      </GroupCard>,
      <GroupCard key="use" title="Which model does what">
        <ul className="wm-use m-0" aria-label="Which model does what" aria-busy={busy || undefined}>
          {grouped(work, providers).map(([key, g]) => (
            <li key={key}>
              {g.model ? (
                <div className="min-w-0 break-words font-[550]">
                  {g.model.name}
                  <span className={`block font-normal ${HELP}`}>{providers.find((p) => p.id === g.model!.providerID)?.name ?? g.model.providerID}</span>
                </div>
              ) : (
                <StatePill tone="warn">No model now</StatePill>
              )}
              <ul className="m-0 list-none p-0 text-text-muted">
                {g.jobs.map((w) => (
                  <li key={w.id}>{w.name}</li>
                ))}
              </ul>
              {g.why && <p className={`wm-use-why m-0 ${HELP}`}>{g.why}</p>}
            </li>
          ))}
        </ul>
        <p className={HELP}>Titles, handoffs and summaries use the Summary model, set under Models.</p>
      </GroupCard>,
    ];
  }

  // the budget keeps one place in the tree, so it is not remounted (and re-read) when the list above arrives
  return (
    <>
      {groups}
      {budgetGroup}
    </>
  );
}
