// What both halves of the link share. It is loopback HTTP; every request carries the secret of this start in LINK_HEADER (not
// `authorization`: a piped worker request keeps its own).
export const LINK_HEADER = "x-manta-link";

export async function readJson(req, max = 4 * 1048576) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > max) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

/** Pack files travel to the process as base64 beside the run; 16 MiB of them at most (packs.mjs). */
export const MAX_SUBMIT_BYTES = 32 * 1048576;

/** On a machine's tool call to the server: where the run's uploaded copy of the named file is (URI encoded). */
export const FILE_HEADER = "x-manta-file";
/** On a machine's call about hosted pages: the sessions of the run's conversations, the only pages the call covers (comma separated). */
export const SESSIONS_HEADER = "x-manta-sessions";
