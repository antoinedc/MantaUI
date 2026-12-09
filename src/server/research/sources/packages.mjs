// packages — deps.dev (versions, licences, advisories, deprecation for seven ecosystems) and the npm registry's keyword search.
import { ResearchError } from "../transport.mjs";
import { collapse, isoDay } from "./util.mjs";

const DEPS_API = "https://api.deps.dev/v3/systems";
const NPM_SEARCH = "https://registry.npmjs.org/-/v1/search";
const PACKAGE_SYSTEMS = Object.freeze({ npm: "NPM", pypi: "PYPI", go: "GO", maven: "MAVEN", cargo: "CARGO", nuget: "NUGET", rubygems: "RUBYGEMS" });
const PACKAGE_PREFIX_RE = /^(npm|pypi|go|maven|cargo|nuget|rubygems)\s*:\s*(\S.*)$/i;
const repoUrl = (u) => (typeof u === "string" ? u.replace(/^git\+/, "").replace(/\.git$/, "") : "");

export function createPackages(kit) {
  const notFound = (ecosystem, name) => new ResearchError(`No package ${ecosystem}:${name} found; check the spelling, or search by keyword without a prefix (npm only)`, "failed");

  async function facts(system, ecosystem, name) {
    const enc = encodeURIComponent(name);
    const res = await kit.getResponse(`${DEPS_API}/${system}/packages/${enc}`);
    if (res.status === 404) throw notFound(ecosystem, name);
    if (res.status !== 200) throw kit.httpError(`deps.dev answered with status ${res.status}`, res);
    const pkg = kit.parseJson(res.body.toString("utf-8"), "deps.dev");
    const versions = (Array.isArray(pkg.versions) ? pkg.versions : []).filter((v) => typeof v?.versionKey?.version === "string");
    if (versions.length === 0) throw notFound(ecosystem, name);
    const newest = [...versions].sort((a, b) => String(b.publishedAt ?? "").localeCompare(String(a.publishedAt ?? "")));
    const chosen = versions.find((v) => v.isDefault === true) ?? newest.find((v) => !v.isDeprecated) ?? newest[0];
    const out = { title: `${ecosystem}:${name}`, url: `https://deps.dev/${ecosystem}/${enc}`, version: chosen.versionKey.version, date: isoDay(chosen.publishedAt) };
    let detail = null;
    let gap = null;
    try {
      const d = await kit.getResponse(`${DEPS_API}/${system}/packages/${enc}/versions/${encodeURIComponent(chosen.versionKey.version)}`);
      if (d.status === 200) detail = kit.parseJson(d.body.toString("utf-8"), "deps.dev");
      else gap = `deps.dev answered with status ${d.status}`;
    } catch (e) {
      gap = String(e?.message ?? e); // the package line stands without its licence and advisories, and the answer says so
    }
    const licenses = Array.isArray(detail?.licenses) ? detail.licenses.filter((l) => typeof l === "string") : [];
    const deprecated = chosen.isDeprecated === true || detail?.isDeprecated === true;
    const link = (label) => (Array.isArray(detail?.links) ? detail.links.find((l) => l?.label === label)?.url : undefined);
    const result = {
      ...out,
      license: licenses.length > 0 ? licenses.join(", ") : null,
      deprecated,
      ...(deprecated && chosen.deprecatedReason ? { deprecatedReason: collapse(chosen.deprecatedReason).slice(0, 200) } : {}),
      advisories: Array.isArray(detail?.advisoryKeys) ? detail.advisoryKeys.length : null,
      ...(link("HOMEPAGE") ? { homepage: link("HOMEPAGE") } : {}),
      ...(link("SOURCE_REPO") ? { repo: repoUrl(link("SOURCE_REPO")) } : {}),
      recent: newest.slice(0, 5).map((v) => ({ version: v.versionKey.version, date: isoDay(v.publishedAt) })),
    };
    return { result, gap };
  }

  return {
    id: "packages",
    async search(query) {
      const m = PACKAGE_PREFIX_RE.exec(query.trim());
      if (m) {
        const { result, gap } = await facts(PACKAGE_SYSTEMS[m[1].toLowerCase()], m[1].toLowerCase(), m[2].trim());
        return { results: [result], ...(gap ? { status: "partial", note: `Licence and advisories are missing: the version details couldn't be read (${gap})` } : {}) };
      }
      const json = kit.parseJson(await kit.getJson(`${NPM_SEARCH}?text=${encodeURIComponent(query)}&size=8`), "The npm registry");
      if (!Array.isArray(json?.objects)) throw new ResearchError("The npm registry's answer wasn't understood", "failed");
      return {
        results: json.objects.slice(0, 8).flatMap((o) => {
          const p = o?.package;
          if (typeof p?.name !== "string") return [];
          return [
            {
              title: `npm:${p.name}`,
              url: p.links?.npm ?? `https://www.npmjs.com/package/${p.name}`,
              version: p.version ?? null,
              date: isoDay(p.date),
              ...(p.license ? { license: String(p.license) } : {}),
              weeklyDownloads: o.downloads?.weekly ?? 0,
              ...(p.description ? { description: collapse(p.description).slice(0, 300) } : {}),
            },
          ];
        }),
      };
    },
  };
}
