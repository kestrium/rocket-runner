import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseConfig } from "../src/runner/config.ts";
import type { Config } from "../src/runner/config.ts";

export const FAKE_CLAUDE = resolve(import.meta.dirname, "fixtures/fake-claude.ts");

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function tempDir(): { dir: string; drop(): void } {
  const dir = mkdtempSync(join(tmpdir(), "rocket-test-"));
  return { dir, drop: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

/** A Rocket folder and a projects folder with one repo, `app`, on main with one commit. */
export function workspace(extra: object = {}): { cfg: Config; root: string; repo: string; drop(): void } {
  const { dir, drop } = tempDir();
  const repo = join(dir, "projects", "app");
  const home = join(dir, "home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(home);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "readme.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  const cfg = parseConfig({ name: "desk", port: 0, projectsDir: join(dir, "projects"), minFreeDiskGb: 0, agents: { claude: { command: FAKE_CLAUDE, secrets: ["FAKE_LOG"] } }, ...extra }, home);
  return { cfg, root: dir, repo, drop };
}

export async function eventually<T>(look: () => T | undefined | false | null, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = look();
    if (v) return v;
    if (Date.now() > end) throw new Error("it did not happen in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}

export { existsSync, join };
