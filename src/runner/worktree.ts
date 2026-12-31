import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./exec.ts";

async function ok(dir: string, ...args: string[]): Promise<boolean> {
  return (await git(dir, args)).code === 0;
}

async function defaultBase(repo: string): Promise<string> {
  await git(repo, ["fetch", "--quiet"], 60_000); // offline or without a remote, what is here will do
  const head = await git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim();
  for (const b of ["origin/main", "origin/master"]) if (await ok(repo, "rev-parse", "--verify", "--quiet", b)) return b;
  return "HEAD";
}

/**
 * A worktree of `repo` at `path` on `branch`, made from `from` or the default branch. An existing branch is reused.
 * What is at `path` already was left half made when the runner stopped, before any agent saw it, so it is made again.
 */
export async function addWorktree(repo: string, path: string, branch: string, from?: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    await git(repo, ["worktree", "remove", "--force", "--force", path], 300_000);
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  await git(repo, ["worktree", "prune"]);
  const exists = await ok(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
  // --no-track: the branch must not push to the branch it was made from.
  const args = exists ? ["worktree", "add", path, branch] : ["worktree", "add", "--no-track", "-b", branch, path, from ?? (await defaultBase(repo))];
  const r = await git(repo, args, 300_000);
  if (r.code !== 0) throw new Error(`could not make a worktree: ${r.stderr.trim().slice(-300)}`);
}

/** Removes a worktree whose work is all committed. Returns why it was kept, or null. The branch always stays. */
export async function removeWorktree(repo: string, path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  const s = await git(path, ["status", "--porcelain"]);
  if (s.code !== 0) return "its state could not be read";
  if (s.stdout.trim()) return "it has uncommitted changes";
  // git follows a linked node_modules on Windows and would empty the folder it points to, so links go first.
  unlinkLinks(path, 3);
  const r = await git(repo, ["worktree", "remove", path], 300_000);
  return r.code === 0 ? null : r.stderr.trim().slice(-200);
}

function unlinkLinks(dir: string, depth: number): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (lstatSync(p).isSymbolicLink()) {
      if (e.name !== "node_modules") continue;
      try {
        unlinkSync(p);
      } catch {
        rmdirSync(p);
      }
    } else if (e.isDirectory() && depth > 0 && e.name !== "node_modules" && e.name !== ".git") unlinkLinks(p, depth - 1);
  }
}
