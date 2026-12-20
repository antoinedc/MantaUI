// Share link for a page (spec §4.A, step 1): the person presses Share on a page, and the box copies THAT version into the existing hosted pages (`registerPage`,
// `/pages/<sub>`, the public route with today's policy, untouched) for seven days. The copy is the agent's own file: no link script, no notes. `serve_page` and the pages it made
// are not changed. A box with no published address cannot make a link anyone could open, and says so (registerPage's own sentence).
import { randomBytes } from "node:crypto";
import { registerPage as hostPage } from "../servePage.mjs";
import { ArtifactError } from "./artifactBook.mjs";

export const SHARE_TTL_HOURS = 7 * 24;

/**
 * @param {{ book: { pageIdOf: Function, get: Function }, store: { file: (pageId: string) => string }, baseUrl: () => string, publish?: (evt: object) => void,
 *   registerPage?: typeof hostPage, genSubdomain?: () => string }} deps
 */
export function createPageShare({ book, store, baseUrl, publish, registerPage = hostPage, genSubdomain = () => `share-${randomBytes(8).toString("hex")}` }) {
  /** `artifacts:share-page {id}` → `{ ok, url, expiresAt }`. A new random address each time, so a link already given out is never extended or replaced by another press. */
  return async function share({ id } = {}) {
    const { pageId } = book.pageIdOf(id);
    if ((await book.get({ id })).availability !== "available") throw new ArtifactError("not_found", "The page isn’t there any more, so there is nothing to share.", 404);
    const result = await registerPage({ subdomain: genSubdomain(), filePath: store.file(pageId), ttlHours: SHARE_TTL_HOURS }, { baseUrl: baseUrl(), publish });
    if (!result.ok) throw new ArtifactError("unavailable", result.error, 409);
    return { ok: true, url: result.url, expiresAt: result.expiresAt };
  };
}
