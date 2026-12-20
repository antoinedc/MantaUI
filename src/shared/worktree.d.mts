export function deriveWorktree(input: {
  repoRoot: string;
  name: string;
  root?: string;
  dirExists: (p: string) => boolean;
  branchExists: (b: string) => boolean;
}): { path: string; branch: string };

export function isWorktreeDirtyError(stderr: string | null | undefined): boolean;

export const NO_SPACE: "NO_SPACE";
export const WORKTREE_DISK_FLOOR_BYTES: number;
export function isNoSpaceError(err: unknown): boolean;
export function checkoutBytesOf(lsTreeOutput: string): number;
