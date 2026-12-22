// Wire shape of one item of the box's `artifacts:list` channel (src/server/artifacts.mjs; the iOS app
// decodes the same rows). The desktop uses it for the preview overlay and the inline media.

export type ArtifactKind = "link" | "image" | "file" | "plan";
export type ArtifactOrigin = "user" | "agent";

// Derived plan lifecycle. The box sends "draft" until a plan→job link exists.
export type PlanStatus = "draft" | "approved" | "building" | "done";

export type ArtifactExpiryState = "live" | "soon" | "expired" | "never";

// `null` on the item = no expiry concept (plain files, links, plans). A hosted
// page with no TTL is `{ state: "never", expiresAt: null }`.
export type ArtifactExpiry = {
  state: ArtifactExpiryState;
  expiresAt: number | null;
};

export type ArtifactPlanInfo = {
  status: PlanStatus;
  steps: number;
  pageUrl: string | null;
  // Non-null iff `pageUrl` is null.
  pageUrlReason: "other-session" | "no-public-address" | null;
  fileAvailable: boolean;
};

export type ArtifactItem = {
  id: string; // part id (".0/.1" suffixed), "page:<sub>", "outbox:<path>", "plan:<rel>"
  kind: ArtifactKind;
  origin: ArtifactOrigin;
  label: string;
  href: string; // box path, data: URI, or URL
  mime: string | null; // null for links
  size: number | null;
  at: number; // epoch ms
  messageId: string | null; // owning message; null when none
  context: string | null; // links / hosted pages only
  isHosted: boolean; // true only for serve_page rows
  expiry: ArtifactExpiry | null;
  plan: ArtifactPlanInfo | null; // kind "plan" only
};
