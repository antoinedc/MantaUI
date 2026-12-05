// A tiny OpenCode V2 router for tests of opencode.mjs. `routes` maps
// "METHOD /path" (exact pathname) to a body | Response | ({url, query, body, …}) => …;
// anything not listed is a 599, so an unexpected request fails the test loudly.
// Every request is recorded and handed to the test body.

export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/**
 * Bind the router to a module's transport hooks (`_setOcTransport`,
 * `_resetSessionDirectoryCache` from opencode.mjs) and return `withV2(routes, fn)`.
 */
export function makeWithV2({ setTransport, resetSessionDirectoryCache }) {
  return async function withV2(routes, fn) {
    const calls = [];
    setTransport(async (url, init = {}) => {
      const u = new URL(String(url));
      const method = init.method ?? "GET";
      const call = {
        method,
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
        body: init.body ? JSON.parse(init.body) : undefined,
        headers: init.headers ?? {},
        signal: init.signal,
        url: String(url),
      };
      calls.push(call);
      const h = routes[`${method} ${u.pathname}`];
      if (h === undefined) return new Response(`unexpected ${method} ${u.pathname}`, { status: 599 });
      const out = typeof h === "function" ? await h(call) : h;
      if (out instanceof Response) return out;
      return out === undefined || out === null ? new Response(null, { status: 204 }) : json(out);
    });
    try {
      await fn(calls);
    } finally {
      setTransport(null);
      resetSessionDirectoryCache();
    }
    return calls;
  };
}
