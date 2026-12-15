// ===== Telling the box which project summaries the owner actually SAW (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.4, §11.1) =====
//
// The summary writer writes for a reader who already has the earlier text, and that is what the owner saw, not what the box last wrote. This reports,
// invisibly, when a stored summary was on screen: the Projects view is open, the window is visible AND focused, and at least half of the project's
// summary block is in the viewport, all continuously for 2 seconds; or when a manual refresh's new text was just shown while the window was visible
// (counted at once). Plain code over injected reads (is the window visible / focused), the clock (timers) and `send`, so it is tested with fake timers.
//
// - One report per (project, version) — a version is the summary's `writtenAt` — and the same version again only after 5 minutes (it moves "when" forward).
// - Reports are BATCHED: they wait up to 10 s and go out as ONE call carrying every pending report, the newest per project (≤ 50 per call).
// - A call that fails because the box has no such channel (an older box) stops reporting for the page session. Any other failure (a dropped connection,
//   a laptop waking from sleep, a 5xx) keeps the reports pending and retries with the next batch, backing off from 10 s up to 2 minutes; a box that answers
//   {ok:false} is not a failure.
// - Seeing a summary changes nothing on screen and never asks for a rewrite.

export type SeenReport = { slug: string; writtenAt: number; via: "view" | "refresh" };
export type SummaryBlockState = { slug: string; writtenAt: number | null };

/** How long a block must stay in view (window visible and focused) before it counts as seen. */
export const SEEN_VIEW_MS = 2000;
/** The same version is reported again only after this long. */
export const SEEN_REPEAT_MS = 5 * 60_000;
/** Reports wait this long to go out together. */
export const SEEN_BATCH_MS = 10_000;
/** The box takes 1..50 reports per call. */
export const SEEN_BATCH_MAX = 50;
/** After a failed call the retry waits SEEN_BATCH_MS, then twice that, … at most this long. */
export const SEEN_RETRY_MAX_MS = 2 * 60_000;

/** An older box answers an unknown channel with this sentence (`rpc` in the box's `rpc.mjs`): it can never take a report, so reporting stops. */
export const isUnsupportedChannel = (e: unknown): boolean => /unknown rpc channel/i.test(e instanceof Error ? e.message : String(e));

type Options = {
  send: (items: SeenReport[]) => Promise<unknown>;
  /** The window is visible AND focused (Page Visibility + `document.hasFocus()`). */
  foreground: () => boolean;
  /** The window is visible (Page Visibility only): a refresh shown while the window was hidden is not "seen". */
  visible: () => boolean;
  /** Did the call fail because this box can never take it? Default: the box's "unknown rpc channel" answer. */
  isUnsupported?: (e: unknown) => boolean;
};

export class SummarySeenReporter {
  private readonly opts: Options;
  private blocks = new Map<string, number | null>();
  private inView = new Set<string>();
  private timers = new Map<string, { timer: ReturnType<typeof setTimeout>; version: number }>();
  private last = new Map<string, { writtenAt: number; at: number }>();
  /** slug → the summary's writtenAt when the refresh button was pressed: the next, newer text is the refresh's. */
  private refreshing = new Map<string, number>();
  private pending = new Map<string, SeenReport>();
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private dead = false;
  private failures = 0;

  constructor(opts: Options) {
    this.opts = opts;
  }

  /** The project summaries on the page now (`writtenAt` null: nothing stored, nothing to report). Called on every change. */
  setBlocks(blocks: ReadonlyArray<SummaryBlockState>): void {
    if (this.dead) return;
    const next = new Map(blocks.map((b) => [b.slug, b.writtenAt]));
    for (const slug of [...this.blocks.keys()]) {
      if (!next.has(slug)) {
        this.clearTimer(slug);
        this.inView.delete(slug);
        this.refreshing.delete(slug);
      }
    }
    this.blocks = next;
    // a manual refresh's new text has just been displayed
    for (const [slug, before] of [...this.refreshing]) {
      const now = next.get(slug);
      if (now == null || now <= before) continue;
      this.refreshing.delete(slug);
      if (this.opts.visible()) this.queue(slug, now, "refresh");
    }
    for (const slug of next.keys()) this.evaluate(slug);
  }

  /** The block of `slug` is (true) or is not (false) at least half inside the viewport. */
  setVisible(slug: string, inView: boolean): void {
    if (this.dead) return;
    if (inView) this.inView.add(slug);
    else this.inView.delete(slug);
    this.evaluate(slug);
  }

  /** The window was shown, hidden, focused or blurred. */
  foregroundChanged(): void {
    if (this.dead) return;
    for (const slug of this.blocks.keys()) this.evaluate(slug);
  }

  /** The refresh button of `slug` was pressed: the next newer text that is displayed counts as seen at once. */
  refreshPressed(slug: string): void {
    this.refreshing.set(slug, this.blocks.get(slug) ?? 0);
  }

  /** The refresh did not write anything new. */
  refreshFailed(slug: string): void {
    this.refreshing.delete(slug);
  }

  /** The view is closing: what is already pending was seen, so it goes out now; every timer stops. */
  dispose(): void {
    for (const slug of [...this.timers.keys()]) this.clearTimer(slug);
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = null;
    if (!this.dead) this.flush(false);
    this.dead = true;
    this.pending.clear();
  }

  private clearTimer(slug: string): void {
    const t = this.timers.get(slug);
    if (t) clearTimeout(t.timer);
    this.timers.delete(slug);
  }

  /** Is this block, right now, a candidate for "seen" (it has a stored text, is half in view, and the window is up front)? */
  private candidate(slug: string): number | null {
    const version = this.blocks.get(slug);
    return !this.dead && version != null && this.inView.has(slug) && this.opts.foreground() ? version : null;
  }

  private evaluate(slug: string): void {
    const version = this.candidate(slug);
    const cur = this.timers.get(slug);
    if (version == null) {
      this.clearTimer(slug);
      return;
    }
    if (cur && cur.version === version) return;
    this.clearTimer(slug);
    const last = this.last.get(slug);
    const wait = last && last.writtenAt === version ? Math.max(SEEN_VIEW_MS, last.at + SEEN_REPEAT_MS - Date.now()) : SEEN_VIEW_MS;
    const timer = setTimeout(() => this.fire(slug, version), wait);
    this.timers.set(slug, { timer, version });
  }

  private fire(slug: string, version: number): void {
    this.timers.delete(slug);
    if (this.candidate(slug) !== version) return;
    this.queue(slug, version, "view");
    this.evaluate(slug); // still in view: the next report of this version is 5 minutes off
  }

  private queue(slug: string, writtenAt: number, via: SeenReport["via"]): void {
    if (this.dead) return;
    this.last.set(slug, { writtenAt, at: Date.now() });
    this.pending.set(slug, { slug, writtenAt, via });
    this.clearTimer(slug); // the 2 s wait is over (a refresh skips it); it is re-armed by evaluate with the 5-minute rule
    this.scheduleBatch();
  }

  private scheduleBatch(delay = SEEN_BATCH_MS): void {
    if (this.batchTimer || this.dead) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      this.flush(true);
    }, delay);
  }

  private flush(more: boolean): void {
    if (this.dead || this.pending.size === 0) return;
    const items = [...this.pending.values()].slice(0, SEEN_BATCH_MAX);
    for (const it of items) this.pending.delete(it.slug);
    if (more && this.pending.size > 0) this.scheduleBatch();
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(this.opts.send(items));
    } catch {
      result = Promise.reject(new Error("send failed"));
    }
    // A background report, not a user action: nothing is shown either way.
    result.then(
      () => {
        this.failures = 0;
      },
      (e) => this.failed(items, e),
    );
  }

  /** The call failed. An older box can never take it: reporting ends. Anything else (transport) keeps the reports pending and retries, backing off. */
  private failed(items: SeenReport[], e: unknown): void {
    if (this.dead) return;
    if ((this.opts.isUnsupported ?? isUnsupportedChannel)(e)) {
      this.stop();
      return;
    }
    this.failures += 1;
    for (const it of items) if (!this.pending.has(it.slug)) this.pending.set(it.slug, it); // a newer report of the same project, queued meanwhile, wins
    this.scheduleBatch(Math.min(SEEN_RETRY_MAX_MS, SEEN_BATCH_MS * 2 ** (this.failures - 1)));
  }

  private stop(): void {
    this.dead = true;
    for (const slug of [...this.timers.keys()]) this.clearTimer(slug);
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = null;
    this.pending.clear();
  }
}
