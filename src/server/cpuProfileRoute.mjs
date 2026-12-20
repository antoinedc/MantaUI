// cpuProfileRoute.mjs — the on-demand CPU profile, for the box owner and the lead with curl (no UI control, no opencode tool):
//   POST /api/diagnostics/cpu-profile  {seconds: 1–300, intervalUs?: 250–10000, default 1000}
//        → 200 {file, bytes, line} after `seconds` (file is null when the disk said no: `line` says why)
//        → 400 {error}  bad input;  409 {error: "busy", current}  a freeze or another capture is being profiled right now;
//          500 {error}  the profiler is off, its worker is gone, or it failed (the error says which)
//   GET  /api/diagnostics/cpu-profiles → 200 {dir, files: [{name, size, mtime}]}, newest first
// Behind the box-token gate like every /api route (index.mjs). The profile itself is taken by the watchdog worker, which owns the one inspector
// session (blockProfiler.mjs / blockWatchdog.mjs); this file only validates and relays.

export const CAPTURE_LIMITS = Object.freeze({ minSeconds: 1, maxSeconds: 300, minIntervalUs: 250, maxIntervalUs: 10_000, defaultIntervalUs: 1000 });

/** @returns {{ok: true, seconds: number, intervalUs: number} | {ok: false, error: string}} */
export function parseCaptureRequest(body) {
  const { minSeconds, maxSeconds, minIntervalUs, maxIntervalUs, defaultIntervalUs } = CAPTURE_LIMITS;
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: `body must be a JSON object like {"seconds": 60}` };
  const { seconds, intervalUs = defaultIntervalUs } = body;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < minSeconds || seconds > maxSeconds) {
    return { ok: false, error: `seconds must be a number from ${minSeconds} to ${maxSeconds}` };
  }
  if (!Number.isInteger(intervalUs) || intervalUs < minIntervalUs || intervalUs > maxIntervalUs) {
    return { ok: false, error: `intervalUs must be a whole number from ${minIntervalUs} to ${maxIntervalUs}` };
  }
  return { ok: true, seconds, intervalUs };
}

/**
 * @param {{ capture: (req: {seconds: number, intervalUs: number}) => Promise<any>, list: () => Promise<any[]>, dir: string,
 *           readJsonBody: (req: any) => Promise<any>, respondJson: (res: any, status: number, body: any) => void, warn?: Function }} deps
 * @returns {(req: any, res: any, url: URL) => Promise<boolean>} true when it answered
 */
export function createCpuProfileRoute({ capture, list, dir, readJsonBody, respondJson, warn = console.warn }) {
  return async function handleCpuProfile(req, res, url) {
    if (url.pathname === "/api/diagnostics/cpu-profiles") {
      if (req.method !== "GET") {
        respondJson(res, 405, { error: "method not allowed" });
        return true;
      }
      try {
        respondJson(res, 200, { dir, files: await list() });
      } catch (e) {
        // class-2 (BET-1460): the lead's curl on the box; never reaches a user's screen
        respondJson(res, 500, { error: String(e?.message ?? e) });
      }
      return true;
    }
    if (url.pathname !== "/api/diagnostics/cpu-profile") return false;
    if (req.method !== "POST") {
      respondJson(res, 405, { error: "method not allowed" });
      return true;
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      respondJson(res, 400, { error: `invalid JSON body: ${e?.message ?? e}` });
      return true;
    }
    const parsed = parseCaptureRequest(body);
    if (!parsed.ok) {
      respondJson(res, 400, { error: parsed.error });
      return true;
    }
    try {
      const done = await capture({ seconds: parsed.seconds, intervalUs: parsed.intervalUs });
      if (done.busy) respondJson(res, 409, { error: "busy", current: done.current });
      else respondJson(res, 200, { file: done.file, bytes: done.bytes, line: done.line });
    } catch (e) {
      // class-2 (BET-1460): the lead's curl on the box; never reaches a user's screen. The raw message says what the profiler said.
      warn("[cpu-profile] capture failed:", e?.message ?? e);
      respondJson(res, 500, { error: String(e?.message ?? e) });
    }
    return true;
  };
}
