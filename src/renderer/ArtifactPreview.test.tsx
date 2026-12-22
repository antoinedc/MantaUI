// @vitest-environment jsdom
//
// The preview's header has Download, Expand and Close and no Attach: the conversation's Artifacts panel, the one place that
// attached a previewed file, is gone.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, type Harness } from "./testHarness";
import { ArtifactPreview } from "./ArtifactPreview";
import type { Artifact } from "./artifacts";

const artifact: Artifact = {
  id: "id",
  kind: "file",
  origin: "agent",
  label: "report.pdf",
  href: "/home/dev/outbox/report.pdf",
  mime: "application/pdf",
  size: null,
  at: 0,
  messageId: null,
  context: null,
  isHosted: false,
  expiry: null,
  plan: null,
};

function preview(props: Partial<Parameters<typeof ArtifactPreview>[0]> = {}) {
  return mount(
    <ArtifactPreview
      artifacts={[artifact]}
      index={0}
      onClose={() => {}}
      onDownload={() => {}}
      {...props}
    />,
  );
}

describe("ArtifactPreview header", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.unstubAllGlobals();
  });

  it("has no Attach button", () => {
    h = preview();
    expect(h.container.querySelector('button[aria-label="Attach"]')).toBeNull();
  });

  it("keeps the Download button", () => {
    h = preview();
    expect(h.container.querySelector('button[aria-label="Download"]')).toBeTruthy();
  });
});
