// A fake box for the `manta` plugin's tool tests (lead-plugin.test.mjs, topic-tools.test.mjs). Not a test file.

// every fetch is recorded in the returned `calls` and answered with `status` and the JSON `body` ("throw" refuses the connection)
export function serveJson(status, body) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ method: init.method, path: new URL(String(url)).pathname, headers: { ...init.headers }, body: init.body ? JSON.parse(init.body) : undefined });
    if (status === "throw") throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify(body), { status });
  };
  return calls;
}
