// What a worker can be sent beyond the first protocol. An older worker refuses unknown file paths, so it says in `hello` which
// of `commands`, `paths` and `secrets` it knows, and is sent only those.
export const KNOWS = Object.freeze(["commands", "paths", "secrets"]);

/** Home folders a pack file may only lie under for a worker that knows the word. */
export const PACK_NEEDS = Object.freeze({ ".local/bin/": "commands", "bin/": "commands", ".claude/skills/": "paths", ".manta-uploads/": "paths" });

/** The run's params without what a worker that knows `knows` would refuse. */
export function sentTo(params, knows = []) {
  if (!params.pack) return params;
  const takes = ({ path }) => Object.entries(PACK_NEEDS).every(([folder, word]) => !path.startsWith(folder) || knows.includes(word));
  return { ...params, pack: params.pack.filter(takes) };
}

/** The attached files of `params` that `sent` (what `sentTo` made of them) leaves out, by their path in the home folder. */
export const attachedNotTaken = (params, sent) => (params.pack ?? []).filter((f) => f.path.startsWith(".manta-uploads/") && !sent.pack.includes(f)).map((f) => f.path);
