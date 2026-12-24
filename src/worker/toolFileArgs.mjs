// Which argument of a Manta tool's call names a file of the machine it runs on. The machine uploads that file; the box reads the upload
// in its place, never the path. One list for both ends.
export function fileArg(pathname, args) {
  if (pathname === "/api/outbox/push" || pathname === "/api/serve-page") return "filePath";
  if (pathname === "/api/artifacts/deliver") return "path";
  if (pathname === "/api/plan-render") return "file";
  if (pathname === "/api/media") return { save: "sourcePath", show: "path" }[args?.action] ?? null;
  return null;
}
