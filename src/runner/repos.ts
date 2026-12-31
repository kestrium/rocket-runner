import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { REPO_RE } from "../contract.ts";
import type { Config } from "./config.ts";
import { sha256 } from "../util.ts";
import { git } from "./exec.ts";
import type { Place } from "./guard.ts";

/** Repos jobs may run in: the ones named in `repos`, plus git repos directly inside projectsDir. A name given in `repos` is the only one that folder has. */
export function repoDirs(cfg: Config): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, dir] of Object.entries(cfg.repos)) if (existsSync(dir)) out.set(name, dir);
  const named = [...out.values()];
  if (existsSync(cfg.projectsDir)) {
    for (const e of readdirSync(cfg.projectsDir, { withFileTypes: true })) {
      const dir = join(cfg.projectsDir, e.name);
      if (e.isDirectory() && REPO_RE.test(e.name) && !out.has(e.name) && existsSync(join(dir, ".git")) && !named.some((n) => same(n, dir))) out.set(e.name, dir);
    }
  }
  return out;
}

export function repoDir(cfg: Config, name: string): string {
  const dir = repoDirs(cfg).get(name);
  if (!dir) throw new Error(`no repo named ${name.slice(0, 100)}`);
  return dir;
}

export function inside(path: string, root: string): boolean {
  const norm = (p: string) => (process.platform === "linux" ? resolve(p) : resolve(p).toLowerCase());
  const [p, r] = [norm(path), norm(root)];
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

const same = (a: string, b: string) => inside(a, b) && inside(b, a);

export async function listRepos(cfg: Config): Promise<{ repos: { name: string; branch: string; dirty: boolean }[] }> {
  const all = [...repoDirs(cfg)];
  const repos: { name: string; branch: string; dirty: boolean }[] = [];
  for (let i = 0; i < all.length; i += 8) {
    repos.push(
      ...(await Promise.all(
        all.slice(i, i + 8).map(async ([name, dir]) => {
          const r = await git(dir, ["status", "--porcelain", "--branch", "--untracked-files=normal"], 20_000);
          const [head = "", ...changes] = r.stdout.split(/\r?\n/).filter(Boolean);
          return { name, branch: r.code === 0 ? head.replace(/^## (No commits yet on )?/, "").split("...")[0]! : "not a git repo", dirty: changes.length > 0 };
        }),
      )),
    );
  }
  return { repos: repos.sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

/** The repo a folder belongs to: by its name in the config, or by its folder name when it is not one of ours. */
export async function placeOf(cfg: Config, dir: string): Promise<Place | null> {
  const r = await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], 10_000);
  const [common, root] = r.stdout.trim().split(/\r?\n/);
  if (r.code !== 0 || !common || !root) return null;
  // The common dir of a worktree is its main repo's .git, so a worktree counts as its repo.
  const top = resolve(common.replace(/[\\/]\.git[\\/]?$/, ""));
  const folder = relative(realpathSync.native(root), realpathSync.native(dir)).replace(/\\/g, "/");
  for (const [name, d] of repoDirs(cfg)) if (same(top, realpathSync.native(d)) || same(top, d)) return { repo: name, known: true, root: resolve(root), folder };
  return { repo: basename(top).replace(/[^A-Za-z0-9._-]/g, "_") || "unknown", known: false, root: resolve(root), folder };
}

/** Stands for the files in a folder's repo as they are now: the last commit and everything changed since. */
export async function repoState(dir: string): Promise<string> {
  const parts = await Promise.all([git(dir, ["rev-parse", "HEAD"]), git(dir, ["status", "--porcelain"]), git(dir, ["diff", "HEAD", "--no-ext-diff"])]);
  return sha256(parts.map((p) => `${p.code}\n${p.stdout}`).join("\n"));
}
