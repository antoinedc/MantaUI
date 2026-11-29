// Add / Edit a research source (docs/screens/research/sources.html, decisions.md §8, §11, §12): a native modal <dialog> opened with
// showModal() (guide `dialog`, like StopTaskDialog), so the browser gives it the inert page, focus containment, the top layer and
// Escape. Fields are native inputs; an error shows at its field once the user has touched it or pressed Add / Save (guides
// `validate-input-after-interaction`, `accessible-error-announcement`: aria-invalid + a text tied by aria-describedby, one alert in
// the footer). Secret values never appear: a value is a `{secret:NAME}` reference and "Insert a secret" lists NAMES only.
// The form's text lives in the card while the dialog is closed-and-reopened; "Manage secrets" hands it to the card to keep.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import type { ResearchSource, ResearchSourceInput } from "../../shared/types";
import { Button } from "../Button";
import { Checkbox } from "../Checkbox";
import { INPUT_BASE } from "../Field";
import { IconButton } from "../IconButton";
import { MantaLoader } from "../MantaLoader";
import { Segmented } from "../Segmented";
import { draftFromSource, draftToInput, emptyDraft, insertSecret, suggestId, validateDraft, type Draft } from "./researchSourcesView";

export type DialogTarget = { mode: "add" } | { mode: "edit"; source: ResearchSource };
export type SubmitResult = { ok: true } | { ok: false; error: string };

const FIELD = `${INPUT_BASE} px-3 py-2`;
const INVALID = "border-danger focus:border-danger";
const KIND_OPTIONS = [
  { id: "command", label: "Program on this box" },
  { id: "url", label: "Web address" },
] as const;

function Row({ id, label, hint, error, children }: { id: string; label: string; hint?: ReactNode; error?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-label font-medium text-text">
        {label}
      </label>
      {children}
      {hint && (
        <span id={`${id}-hint`} className="text-meta text-text-faint">
          {hint}
        </span>
      )}
      {error && (
        <span id={`${id}-err`} className="text-meta text-danger">
          {error}
        </span>
      )}
    </div>
  );
}

const describedBy = (id: string, hint: boolean, error?: string) => [hint ? `${id}-hint` : "", error ? `${id}-err` : ""].filter(Boolean).join(" ") || undefined;

export function ResearchSourceDialog({
  open,
  target,
  restored,
  takenIds,
  secretNames,
  onSubmit,
  onTest,
  onClose,
  onManageSecrets,
}: {
  open: boolean;
  target: DialogTarget;
  /** A form kept while the user went to Secrets: the dialog starts from it. */
  restored: Draft | null;
  /** The ids of the user's own sources (an Add may not reuse one). */
  takenIds: readonly string[];
  /** Names of the shared secrets (never values), for "Insert a secret". */
  secretNames: readonly string[];
  /** Add / Save: the whole `research:sources-save` round trip. Resolves `{ok:true}` (the dialog closes) or the sentence to show. */
  onSubmit: (input: ResearchSourceInput) => Promise<SubmitResult>;
  /** Test the unsaved source with the box's own channel. */
  onTest: (input: ResearchSourceInput) => Promise<{ tone: "ok" | "error"; text: string }>;
  onClose: () => void;
  /** Leave for Secrets, keeping what was typed. */
  onManageSecrets: (draft: Draft) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // a fresh form on every opening
  const [session, setSession] = useState(0);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) setSession((n) => n + 1);
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      dlg.showModal();
      dlg.querySelector<HTMLElement>('[data-field="name"]')?.focus();
    } else if (!open && dlg.open) dlg.close();
  }, [open, session]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const onNativeClose = () => {
      // closed because the page said so (the prop is already false): nothing to tell
      if (openRef.current) onCloseRef.current();
    };
    dlg.addEventListener("close", onNativeClose);
    return () => dlg.removeEventListener("close", onNativeClose);
  }, []);

  const headingId = useId();
  const edit = target.mode === "edit";
  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      data-testid="source-dialog"
      className="m-auto w-[min(600px,calc(100vw-24px))] max-h-[calc(100dvh-32px)] rounded-lg border border-border bg-bg-soft p-0 text-text [overscroll-behavior:contain] backdrop:overflow-hidden backdrop:bg-black/45 backdrop:[overscroll-behavior:contain]"
    >
      {open && (
        <SourceForm
          key={session}
          headingId={headingId}
          edit={edit}
          start={restored ?? (target.mode === "edit" ? draftFromSource(target.source) : emptyDraft())}
          enabled={target.mode === "edit" ? target.source.enabled : true}
          takenIds={takenIds}
          secretNames={secretNames}
          onSubmit={async (input) => {
            const r = await onSubmit(input);
            if (r.ok) ref.current?.close();
            return r;
          }}
          onTest={onTest}
          onCancel={() => ref.current?.close()}
          onManageSecrets={onManageSecrets}
        />
      )}
    </dialog>
  );
}

function SourceForm({
  headingId,
  edit,
  start,
  enabled,
  takenIds,
  secretNames,
  onSubmit,
  onTest,
  onCancel,
  onManageSecrets,
}: {
  headingId: string;
  edit: boolean;
  start: Draft;
  enabled: boolean;
  takenIds: readonly string[];
  secretNames: readonly string[];
  onSubmit: (input: ResearchSourceInput) => Promise<SubmitResult>;
  onTest: (input: ResearchSourceInput) => Promise<{ tone: "ok" | "error"; text: string }>;
  onCancel: () => void;
  onManageSecrets: (draft: Draft) => void;
}) {
  const uid = useId();
  const [draft, setDraft] = useState<Draft>(start);
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [boxError, setBoxError] = useState<string | null>(null);
  const [tested, setTested] = useState<{ tone: "run" | "ok" | "error"; text: string } | null>(null);
  const focusedValue = useRef<number | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const check = validateDraft(draft, { mode: edit ? "edit" : "add", takenIds });
  const touch = (key: string) => setTouched((t) => (t.has(key) ? t : new Set(t).add(key)));
  const shown = (key: string) => submitted || touched.has(key);
  const err = (key: "name" | "id" | "description" | "command" | "url") => (shown(key) ? check.fields[key] : undefined);
  const pairErr = (n: number) => (submitted || touched.has(`pair${n}`) ? check.fields.pairs[n] : undefined);
  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setBoxError(null);
    setTested(null);
  };
  const setPair = (n: number, patch: Partial<{ k: string; v: string }>) => set({ pairs: draft.pairs.map((p, i) => (i === n ? { ...p, ...patch } : p)) });
  const isCommand = draft.kind === "command";
  const kvNoun = isCommand ? "Variable" : "Header";

  const firstInvalid = () => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? null;
  const submit = async () => {
    setSubmitted(true);
    if (!check.ok) {
      // the fields repaint with their errors first; focus the first one then
      requestAnimationFrame(() => firstInvalid()?.focus());
      return;
    }
    setSaving(true);
    setBoxError(null);
    try {
      const r = await onSubmit(draftToInput(draft, enabled));
      if (!r.ok) setBoxError(`Not ${edit ? "saved" : "added"}. ${r.error}`);
    } catch {
      setBoxError("Couldn't save: the box didn't answer. What you typed is still here; try again.");
    } finally {
      setSaving(false);
    }
  };
  const runTest = async () => {
    if (!check.ok) {
      setSubmitted(true);
      setTested({ tone: "error", text: "Not tested: fix the fields marked in red first." });
      return;
    }
    setTested({ tone: "run", text: "Testing with “test”…" });
    try {
      const r = await onTest(draftToInput(draft, true));
      setTested(r);
    } catch {
      setTested({ tone: "error", text: "The test couldn't run: the box didn't answer." });
    }
  };

  return (
    <form
      ref={formRef}
      noValidate
      className="flex max-h-[calc(100dvh-34px)] flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <header className="flex items-center gap-2 px-5 pb-2 pt-4">
        <h2 id={headingId} className="m-0 flex-1 text-title font-semibold text-text">
          {edit ? `Edit “${start.name}”` : "Add a source"}
        </h2>
        <IconButton label="Close" icon={<X />} onClick={onCancel} />
      </header>
      <div className="flex flex-col gap-4 overflow-y-auto px-5 pb-4 pt-2">
        {!edit && (
          <p className="m-0 text-body text-text-muted">
            Agents search it when a question fits its description, in the order of the list. It’s added at the top of your own sources; move it afterwards if you like.
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 min-[520px]:grid-cols-[minmax(0,1fr)_minmax(0,15rem)]">
          <Row id={`${uid}-name`} label="Name" error={err("name")}>
            <input
              id={`${uid}-name`}
              data-field="name"
              type="text"
              required
              maxLength={60}
              autoComplete="off"
              placeholder="Bookface posts"
              value={draft.name}
              aria-invalid={err("name") ? true : undefined}
              aria-describedby={describedBy(`${uid}-name`, false, err("name"))}
              className={`${FIELD} ${err("name") ? INVALID : ""}`}
              onChange={(e) => {
                touch("name");
                set({ name: e.target.value, ...(draft.idTouched || edit ? {} : { id: suggestId(e.target.value) }) });
              }}
              onBlur={() => touch("name")}
            />
          </Row>
          <Row
            id={`${uid}-id`}
            label="Id"
            hint={edit ? "The id can’t change: agents and the library refer to it." : "How agents name it. Lowercase, digits and dashes."}
            error={err("id")}
          >
            <input
              id={`${uid}-id`}
              data-field="id"
              type="text"
              required
              maxLength={30}
              autoComplete="off"
              spellCheck={false}
              placeholder="bookface-posts"
              readOnly={edit}
              value={draft.id}
              aria-invalid={err("id") ? true : undefined}
              aria-describedby={describedBy(`${uid}-id`, true, err("id"))}
              className={`${FIELD} font-mono ${err("id") ? INVALID : ""}`}
              onChange={(e) => {
                touch("id");
                set({ id: e.target.value, idTouched: true });
              }}
              onBlur={() => touch("id")}
            />
          </Row>
        </div>
        <Row id={`${uid}-desc`} label="What it’s good for" hint="Agents read this to decide when to search it. Name the kind of question, not the tool." error={err("description")}>
          <textarea
            id={`${uid}-desc`}
            data-field="desc"
            rows={2}
            maxLength={300}
            placeholder="Full posts from YC’s founder forum, by keyword: fundraising, hiring, pricing advice."
            value={draft.description}
            aria-invalid={err("description") ? true : undefined}
            aria-describedby={describedBy(`${uid}-desc`, true, err("description"))}
            className={`${FIELD} min-h-[3.5rem] resize-y ${err("description") ? INVALID : ""}`}
            onChange={(e) => {
              touch("description");
              set({ description: e.target.value });
            }}
            onBlur={() => touch("description")}
          />
        </Row>
        <div className="flex flex-col gap-1">
          <span className="text-label font-medium text-text">How Manta reaches it</span>
          <div className="flex">
            <Segmented
              label="How Manta reaches it"
              options={KIND_OPTIONS}
              value={draft.kind}
              onChange={(kind) => {
                if (kind !== draft.kind) {
                  set({ kind, pairs: [{ k: "", v: "" }] });
                  setTouched(new Set());
                }
              }}
            />
          </div>
        </div>
        {isCommand ? (
          <Row
            id={`${uid}-cmd`}
            label="Program and arguments, one per line"
            hint={
              <>
                No shell: pipes, quotes and variables aren’t read. One line must be exactly <span className="font-mono">{"{query}"}</span>; it can’t start with a dash.
              </>
            }
            error={err("command")}
          >
            <textarea
              id={`${uid}-cmd`}
              data-field="cmd"
              rows={3}
              spellCheck={false}
              placeholder={"/home/dev/.yc/bin/yc\nposts\n{query}"}
              value={draft.commandText}
              aria-invalid={err("command") ? true : undefined}
              aria-describedby={describedBy(`${uid}-cmd`, true, err("command"))}
              className={`${FIELD} resize-y font-mono ${err("command") ? INVALID : ""}`}
              onChange={(e) => {
                touch("command");
                set({ commandText: e.target.value });
              }}
              onBlur={() => touch("command")}
            />
          </Row>
        ) : (
          <Row
            id={`${uid}-url`}
            label="Address"
            hint={
              <>
                https only. Put <span className="font-mono">{"{query}"}</span> as one value after <span className="font-mono">?</span>, e.g. <span className="font-mono">?q={"{query}"}</span>.
              </>
            }
            error={err("url")}
          >
            <input
              id={`${uid}-url`}
              data-field="url"
              type="url"
              spellCheck={false}
              placeholder="https://search.example.com/api?q={query}"
              value={draft.url}
              aria-invalid={err("url") ? true : undefined}
              aria-describedby={describedBy(`${uid}-url`, true, err("url"))}
              className={`${FIELD} font-mono ${err("url") ? INVALID : ""}`}
              onChange={(e) => {
                touch("url");
                set({ url: e.target.value });
              }}
              onBlur={() => touch("url")}
            />
          </Row>
        )}
        <div className="flex flex-col gap-1">
          <span className="text-label font-medium text-text" id={`${uid}-kv`}>
            {isCommand ? "Environment variables" : "Headers"}
          </span>
          <span className="text-meta text-text-faint">
            Credentials only as a reference to a secret: <span className="font-mono">{"{secret:NAME}"}</span>. The value stays in Secrets and is never shown here.
          </span>
          <div role="group" aria-labelledby={`${uid}-kv`} className="flex flex-col gap-2">
            {draft.pairs.map((p, n) => (
              <div key={n} className="flex flex-col gap-1">
                <div className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] items-center gap-2">
                  <input
                    type="text"
                    aria-label={`${kvNoun} ${n + 1} name`}
                    spellCheck={false}
                    value={p.k}
                    className={`${FIELD} font-mono`}
                    onChange={(e) => setPair(n, { k: e.target.value })}
                    onBlur={() => touch(`pair${n}`)}
                  />
                  <input
                    type="text"
                    aria-label={`${kvNoun} ${n + 1} value`}
                    spellCheck={false}
                    placeholder="{secret:NAME}"
                    value={p.v}
                    aria-invalid={pairErr(n) ? true : undefined}
                    aria-describedby={pairErr(n) ? `${uid}-pair${n}-err` : undefined}
                    className={`${FIELD} font-mono ${pairErr(n) ? INVALID : ""}`}
                    onFocus={() => (focusedValue.current = n)}
                    onChange={(e) => {
                      touch(`pair${n}`);
                      setPair(n, { v: e.target.value });
                    }}
                    onBlur={() => touch(`pair${n}`)}
                  />
                  <IconButton
                    label={`Remove ${kvNoun.toLowerCase()} ${n + 1}`}
                    icon={<X />}
                    onClick={() => set({ pairs: draft.pairs.length > 1 ? draft.pairs.filter((_, i) => i !== n) : [{ k: "", v: "" }] })}
                  />
                </div>
                {pairErr(n) && (
                  <span id={`${uid}-pair${n}-err`} className="text-meta text-danger">
                    {pairErr(n)}
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button tone="default" onClick={() => set({ pairs: [...draft.pairs, { k: "", v: "" }] })}>
              <Plus size={14} aria-hidden="true" />
              {isCommand ? "Add variable" : "Add header"}
            </Button>
            <label className="flex items-center gap-2 text-meta text-text-faint">
              Insert a secret
              <select
                aria-label="Insert a secret into the focused value"
                value=""
                disabled={secretNames.length === 0}
                title={secretNames.length === 0 ? "No secrets yet. Add one in Secrets." : undefined}
                className="h-8 rounded-md border border-border-strong bg-bg-soft px-2 text-meta text-text"
                onChange={(e) => {
                  const name = e.target.value;
                  if (!name) return;
                  const n = focusedValue.current != null && focusedValue.current < draft.pairs.length ? focusedValue.current : 0;
                  setPair(n, { v: insertSecret(draft.pairs[n]?.v ?? "", name) });
                  formRef.current?.querySelector<HTMLInputElement>(`[aria-label="${kvNoun} ${n + 1} value"]`)?.focus();
                }}
              >
                <option value="">Choose…</option>
                {secretNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="text-meta font-medium text-accent-tx hover:underline" onClick={() => onManageSecrets(draft)}>
              Manage secrets
            </button>
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <Checkbox
            checked={draft.private}
            onChange={(v) => set({ private: v })}
            ariaLabel="Private"
            label="Private"
            describedBy={`${uid}-priv`}
          />
          <span id={`${uid}-priv`} className="text-meta text-text-faint">
            Agents may put project details in what they send to it. They use what it says but never quote it or name it as a source.
          </span>
          {!draft.private && (
            <div data-testid="source-consequence" className="rounded-md bg-warn-bg px-2 py-1 text-meta text-warn">
              Outside: agents will keep private project details out of everything they send to this source.
            </div>
          )}
        </div>
      </div>
      <footer className="flex flex-wrap items-center gap-2 border-t border-border-subtle px-5 pb-4 pt-3">
        <Button tone="default" hook="manta-source-form-test" onClick={() => void runTest()}>
          Test
        </Button>
        <span role="status" data-testid="source-form-tested" className={`flex items-center gap-2 text-meta ${tested?.tone === "ok" ? "text-ok" : tested?.tone === "error" ? "text-danger" : "text-text-faint"}`}>
          {tested?.tone === "run" && <MantaLoader size="inline" />}
          {tested?.text}
        </span>
        <span className="flex-1" />
        <Button tone="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button tone="primary" type="submit" loading={saving}>
          {edit ? "Save" : "Add source"}
        </Button>
        {(boxError || (submitted && !check.ok)) && (
          <span role="alert" data-testid="source-form-error" className="basis-full text-label text-danger">
            {boxError ?? check.summary}
          </span>
        )}
      </footer>
    </form>
  );
}
