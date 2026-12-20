// Share link for a page (spec §4.A, step 1): the person presses Share on a page, and the box copies THAT version into the existing hosted pages (`registerPage`,
// `/pages/<sub>`, the public route with today's policy, untouched) for seven days. The copy is the agent's own file: no link script, no notes. `serve_page` and the pages it made
// are not changed. A box with no published address cannot make a link anyone could open, and says so (registerPage's own sentence).
//
// The link is recorded as a `link` artifact the way `serve_page` records one (kind link, source serve_page, `{url, subdomain, expiresAt}`), in the page's own project and task and under a title that names the
// version it is a copy of, so the person finds it, and when it stops working, under Artifacts (Links). It is not "for you": the person made it a moment ago, so it is not Ready.
import { randomBytes } from "node:crypto";
import { registerPage as hostPage } from "../servePage.mjs";
import { ArtifactError } from "./artifactBook.mjs";

export const SHARE_TTL_HOURS = 7 * 24;

/**
 * @param {{ book: { pageIdOf: Function, get: Function, record: Function }, store: { file: (pageId: string) => string }, baseUrl: () => string, publish?: (evt: object) => void,
 *   registerPage?: typeof hostPage, genSubdomain?: () => string, now?: () => number, warn?: (...a: unknown[]) => void }} deps
 */
export function createPageShare({ book, store, baseUrl, publish, registerPage = hostPage, genSubdomain = () => `share-${randomBytes(8).toString("hex")}`, now = Date.now, warn = console.warn }) {
  /** `artifacts:share-page {id}` → `{ ok, url, expiresAt }`. A new random address each time, so a link already given out is never extended or replaced by another press. */
  return async function share({ id } = {}) {
    const { pageId, title, made } = book.pageIdOf(id);
    const got = await book.get({ id });
    if (got.availability !== "available") throw new ArtifactError("not_found", "The page isn’t there any more, so there is nothing to share.", 404);
    const subdomain = genSubdomain();
    const result = await registerPage({ subdomain, filePath: store.file(pageId), ttlHours: SHARE_TTL_HOURS }, { baseUrl: baseUrl(), publish });
    if (!result.ok) throw new ArtifactError("unavailable", result.error, 409);
    // The link is public and live now: a failure to record it is logged, never a reason to tell the person there is no link.
    try {
      book.record({
        sourceKey: `share:${id}:${subdomain}`, versionKey: `share:${subdomain}`, ...made,
        kind: "link", source: "serve_page", title: `${title} (v${got.page?.version ?? 1}, public link)`, preview: null,
        payload: { url: result.url, subdomain, expiresAt: result.expiresAt ?? null, pageArtifactId: id, version: got.page?.version ?? 1 },
        forUser: false, createdAt: now(), expiresAt: result.expiresAt ?? null,
      });
    } catch (e) { warn("[pages] couldn't record the shared link:", e?.message ?? e); }
    return { ok: true, url: result.url, expiresAt: result.expiresAt };
  };
}
