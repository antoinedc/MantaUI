// Retry for the composer's send, so a connection reset between the app, the box
// and opencode never costs the user their message.
//
// ONLY safe for a call that is idempotent on the box. A prompt is: the composer
// mints its message id (`mintMessageId`), manta-server forwards it as the
// opencode message id, and opencode answers a second POST with the same id with
// the original message (spikes/round1-b.md B2) — so a retry after a request that
// did reach the box never creates a second message. A slash command carries no
// id (V2's command route takes none), so it must NOT go through here.

/** The id a message is sent with (opencode's `msg_…` form): the same id on every attempt is what makes a retry safe. The composer and the project page's instruct box mint theirs here. */
export const mintMessageId = (): string => `msg_${crypto.randomUUID().replaceAll("-", "")}`;

/** Waits before the 2nd and 3rd attempt: 3 attempts in about 7.5 s plus the requests' own time. */
export const SEND_RETRY_DELAYS_MS: readonly number[] = [2500, 5000];

/**
 * A failure of the connection or of a gateway in front of the box, not a
 * refusal of the message: ECONNRESET, ETIMEDOUT, "socket hang up", 502/503/504 (by status),
 * the attempt's own deadline, a reply lost mid-read,
 * and the browser's own "Failed to fetch" (the same reset seen from the app's
 * side). The RPC layer turns a non-JSON gateway answer into "HTTP <status>" and
 * the box words an opencode refusal as "opencode <call> <status>: <body>".
 */
export function isTransientSendError(error: unknown): boolean {
  const e = error as { message?: string; name?: string; status?: number } | null;
  // By status first: a JSON gateway error carries the body's own words, not "HTTP 503".
  if (e?.status === 502 || e?.status === 503 || e?.status === 504) return true;
  // The attempt's own deadline (a native TimeoutError).
  if (e?.name === "TimeoutError") return true;
  return /ECONNRESET|ETIMEDOUT|socket hang up|failed to fetch|connection lost while reading the reply|\bHTTP 50[234]\b|\bopencode \w+ 50[234]\b/i.test(e?.message ?? "");
}

/**
 * The inline error once the retries are used up, or null when `error` is not a
 * transient failure. A request that failed this way may still have reached the
 * box, so it says "confirm", never "not sent".
 */
export function transientSendFailureCopy(error: unknown, restored: boolean): string | null {
  if (!isTransientSendError(error)) return null;
  const reason = String((error as { message?: string }).message).trim().slice(0, 120);
  return `Couldn't confirm it was sent (${reason}).${restored ? " It's back in the composer — check the transcript before sending it again." : ""}`;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run `attempt`; on a transient failure wait and run it again, up to
 * `delays.length + 1` attempts. Any other failure, and the last transient one,
 * is thrown unchanged.
 */
export async function sendWithRetry<T>(
  attempt: () => Promise<T>,
  opts: { delays?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const { delays = SEND_RETRY_DELAYS_MS, sleep = defaultSleep } = opts;
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      if (i >= delays.length || !isTransientSendError(e)) throw e;
      await sleep(delays[i]);
    }
  }
}
