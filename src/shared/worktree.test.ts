import { describe, it, expect } from "vitest";
import {
  deriveWorktree,
  isWorktreeDirtyError,
  isNoSpaceError,
  checkoutBytesOf,
} from "./worktree.mjs";

describe("isNoSpaceError", () => {
  it("trusts a code first: our own NO_SPACE, the OS's ENOSPC, errno -28", () => {
    expect(isNoSpaceError(Object.assign(new Error("x"), { code: "NO_SPACE" }))).toBe(true);
    expect(isNoSpaceError(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe(true);
    expect(isNoSpaceError(Object.assign(new Error("x"), { errno: -28 }))).toBe(true);
  });
  it("falls back to git's own words, since git reports through stderr text only", () => {
    expect(isNoSpaceError(new Error("git exited 128: fatal: could not write 'a': No space left on device"))).toBe(true);
    expect(isNoSpaceError("error: unable to write file x: No space left on device")).toBe(true);
  });
  it("is false for any other failure, and for nothing", () => {
    expect(isNoSpaceError(new Error("git exited 128: fatal: 'x' already exists"))).toBe(false);
    expect(isNoSpaceError(Object.assign(new Error("x"), { code: "EACCES" }))).toBe(false);
    expect(isNoSpaceError(null)).toBe(false);
    expect(isNoSpaceError(undefined)).toBe(false);
  });
});

describe("checkoutBytesOf", () => {
  it("sums the blob sizes of `git ls-tree -r -l` output and skips submodule commits", () => {
    const out = [
      "100644 blob 3b18e512dba79e4c8300dd08aeb37f8e728b8dad      12\ta.txt",
      "100755 blob 9daeafb9864cf43055ae93beb0afd6c7d144bfa4    1000\tdir/with space.sh",
      "160000 commit 0123456789012345678901234567890123456789       -\tvendor/sub",
      "120000 blob e69de29bb2d1d6434b8b29ae775ad8c2e48c5391       7\tlink",
    ].join("\n");
    expect(checkoutBytesOf(out)).toBe(1019);
  });
  it("is 0 for an empty tree", () => {
    expect(checkoutBytesOf("")).toBe(0);
  });
});

describe("deriveWorktree", () => {
  const REPO = "/home/me/projects/myapp";
  const PARENT = "/home/me/projects";
  const BASE = "myapp";
  const noDir = () => false;
  const noBranch = () => false;

  it("returns the base sibling + slugged branch when nothing collides", () => {
    const r = deriveWorktree({
      repoRoot: REPO,
      name: "Feature A",
      dirExists: noDir,
      branchExists: noBranch,
    });
    expect(r).toEqual({ path: `${PARENT}/${BASE}-feature-a`, branch: "feature-a" });
  });

  it("falls back to 'session' branch when the name slugifies to empty", () => {
    const r = deriveWorktree({
      repoRoot: REPO,
      name: "!!!",
      dirExists: noDir,
      branchExists: noBranch,
    });
    expect(r).toEqual({ path: `${PARENT}/${BASE}-session`, branch: "session" });
  });

  it("caps a long name to a 32-character branch", () => {
    // The 32-char cap now applies to worktree branches too (BET-1115).
    const name = "x".repeat(40);
    const r = deriveWorktree({
      repoRoot: REPO,
      name,
      dirExists: noDir,
      branchExists: noBranch,
    });
    expect(r.branch).toHaveLength(32);
    expect(r.branch).toBe("x".repeat(32));
  });

  it("appends -2, -3, … when the directory collides", () => {
    const takenDirs = new Set([`${PARENT}/${BASE}-feature-a`]);
    const r = deriveWorktree({
      repoRoot: REPO,
      name: "feature-a",
      dirExists: (p) => takenDirs.has(p),
      branchExists: noBranch,
    });
    expect(r).toEqual({ path: `${PARENT}/${BASE}-feature-a-2`, branch: "feature-a-2" });
  });

  it("appends -2, -3, … when the branch collides", () => {
    const takenBranches = new Set(["feature-a"]);
    const r = deriveWorktree({
      repoRoot: REPO,
      name: "feature-a",
      dirExists: noDir,
      branchExists: (b) => takenBranches.has(b),
    });
    expect(r).toEqual({ path: `${PARENT}/${BASE}-feature-a-2`, branch: "feature-a-2" });
  });

  it("keeps the numeric suffix in lockstep across two collisions", () => {
    // dir AND branch both collide at base + -2 → bump to -3.
    const takenDirs = new Set([
      `${PARENT}/${BASE}-feature-a`,
      `${PARENT}/${BASE}-feature-a-2`,
    ]);
    const takenBranches = new Set(["feature-a", "feature-a-2"]);
    const r = deriveWorktree({
      repoRoot: REPO,
      name: "feature-a",
      dirExists: (p) => takenDirs.has(p),
      branchExists: (b) => takenBranches.has(b),
    });
    expect(r).toEqual({ path: `${PARENT}/${BASE}-feature-a-3`, branch: "feature-a-3" });
  });
});

describe("deriveWorktree with a worktree root", () => {
  const REPO = "/home/me/projects/myapp";
  const ROOT = "/mnt/data/worktrees";

  it("places the worktree under the root instead of beside the repo", () => {
    const r = deriveWorktree({
      repoRoot: REPO,
      name: "Feature A",
      root: ROOT,
      dirExists: () => false,
      branchExists: () => false,
    });
    expect(r).toEqual({ path: `${ROOT}/myapp-feature-a`, branch: "feature-a" });
  });

  it("checks collisions in the root, not beside the repo", () => {
    const taken = new Set([`${ROOT}/myapp-feature-a`]);
    const r = deriveWorktree({
      repoRoot: REPO,
      name: "feature-a",
      root: ROOT,
      // A directory beside the repo is irrelevant once the root is set.
      dirExists: (p) => taken.has(p) || p === "/home/me/projects/myapp-feature-a-2",
      branchExists: () => false,
    });
    expect(r).toEqual({ path: `${ROOT}/myapp-feature-a-2`, branch: "feature-a-2" });
  });
});

describe("isWorktreeDirtyError", () => {
  it("matches git's real dirty-worktree stderr", () => {
    const stderr =
      "fatal: '/repo/feature-a' contains modified or untracked files, use --force to delete it";
    expect(isWorktreeDirtyError(stderr)).toBe(true);
  });

  it("matches an untracked-only variant", () => {
    const stderr =
      "fatal: '/repo/feature-a' contains untracked files, use --force to delete it";
    expect(isWorktreeDirtyError(stderr)).toBe(true);
  });

  it("rejects non-dirty errors (path missing, no 'use --force')", () => {
    expect(isWorktreeDirtyError("fatal: cannot find worktree '/x'")).toBe(false);
    expect(isWorktreeDirtyError("permission denied")).toBe(false);
  });

  it("rejects messages that mention 'force' but no modified/untracked", () => {
    // would-be false positive — must not classify as dirty.
    expect(isWorktreeDirtyError("fatal: unable to force-replace branch")).toBe(false);
  });

  it("handles empty / non-string input safely", () => {
    expect(isWorktreeDirtyError("")).toBe(false);
    expect(isWorktreeDirtyError(undefined as unknown as string)).toBe(false);
    expect(isWorktreeDirtyError(null as unknown as string)).toBe(false);
  });
});
