// Shared routing order for the HTTP artifact test and HTTPS client harness.
// Calls the real auth and upgrade handlers; the harness owns later routing.
export async function finishEarlyRequest({ req, res, url, artifacts, authEngine, upgradeRoutes, respondJson, protectedRoute = true }) {
  if (await artifacts.beforeAuth(req, res, url)) return true;
  if (!protectedRoute) return false;
  const gate = authEngine.authorize({ method: req.method, path: url.pathname, authorization: req.headers.authorization });
  if (!gate.ok) {
    respondJson(res, gate.status, { error: gate.error });
    return true;
  }
  return upgradeRoutes.handle(req, res, url.pathname);
}
