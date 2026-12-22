// Real-git helpers for the publish / ship tests: a git run with a fixed identity and no user or system config.
import { execFileSync } from "node:child_process";

export const GIT_TEST_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
export const sh = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_TEST_ENV, encoding: "utf8" }).trim();
