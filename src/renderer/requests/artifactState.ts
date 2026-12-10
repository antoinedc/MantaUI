import type { Artifact } from "./contracts";

/** Why a request file can't be opened or saved right now (null: it can). The words are the user's; they never name the box's internals. */
export function unavailableArtifact(a: Artifact, now = Date.now()): string | null {
  if (a.availability === "expired" || (a.expiresAt != null && a.expiresAt <= now)) return "This version expired. The answer is still here";
  if (["missing", "stopped", "unreadable"].includes(a.availability)) return "This version is no longer available";
  if (a.availability === "changed") return "This version changed unexpectedly and wasn't opened";
  return null;
}

/** A page opens in the private viewer; anything else is a download. */
export const isPageArtifact = (a: Pick<Artifact, "kind" | "mime">): boolean => a.kind === "page" || a.mime.split(";")[0] === "text/html";
