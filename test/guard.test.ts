import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseConfig } from "../src/runner/config.ts";
import { judge, redact } from "../src/runner/guard.ts";
import type { Finding, GuardContext, ToolCall } from "../src/runner/guard.ts";
import { tempDir } from "./helpers.ts";

const { dir, drop } = tempDir();
after(drop);
const app = join(dir, "app");
const site = join(dir, "site");
const home = join(dir, "rocket");
for (const d of [app, site, home, join(app, "packages", "web"), join(app, "sub")]) mkdirSync(d, { recursive: true });
const json = (d: string, scripts: object) => writeFileSync(join(d, "package.json"), JSON.stringify({ scripts }));
json(app, { ship: "npm run build && vercel --prod", build: "tsc", predeploy: "wrangler deploy", deploy: "echo ok", test: "node --test" });
json(join(app, "packages", "web"), { launch: "vercel --prod", lint: "eslint ." });
writeFileSync(join(app, "ship.sh"), "#!/bin/sh\nset -e\ngit push origin main\n");
writeFileSync(join(app, "fine.sh"), "echo fine\n");
writeFileSync(join(app, "tool.py"), "print('git push origin main')\n");
writeFileSync(join(app, "long.sh"), "# x\n".repeat(50_000) + "git push origin main\n");
writeFileSync(join(app, "Makefile"), "NAME = x\nall: build\nbuild:\n\techo build\nrelease: build push\npush:\n\t@git push origin main\n");

let branches = ["feature"];
function context(gates: object = {}): GuardContext {
  const cfg = parseConfig({ gates, repos: { app, site } }, home);
  return {
    gates: cfg.gates, home,
    place: async (d) => {
      const at = [app, site].find((r) => d.startsWith(r));
      return at ? { repo: at === app ? "app" : "site", known: true, root: at, folder: d.slice(at.length + 1).replace(/\\/g, "/") } : null;
    },
    knows: (r) => r === "app" || r === "site",
    branches: async () => branches,
    hasBranch: async (_, b) => b === "main" || b === "feature",
  };
}
const ask = (command: string, gates: object = {}, dialect: ToolCall["dialect"] = "sh") => judge({ tool: "Bash", input: { command }, cwd: app, dialect }, context(gates));
const actions = (f: Finding[]) => f.map((x) => (x.kind === "gate" ? x.action : "refused"));
async function bash(command: string, gates: object = {}, dialect: ToolCall["dialect"] = "sh"): Promise<string | null> {
  return [...new Set(actions(await ask(command, gates, dialect)))].join(" ") || null;
}
async function table(want: string | null, commands: string[]): Promise<void> {
  for (const c of commands) assert.equal(await bash(c), want, c);
}
const slashes = (p: string) => p.replace(/\\/g, "/");

test("everyday commands run", async () => {
  await table(null, [
    "ls -la", "git status", "git commit -m 'deploy to production'", "git commit -m \"git push origin main\"", "git push origin feature", "git push -u origin HEAD", "git push",
    "npm test", "npm install", "npm run build", "npx tsc --noEmit", "gh pr create --title x --body 'please merge'", "gh pr view 3", "vercel ls", "vercel",
    "echo 'vercel --prod'", "grep -rn 'gh pr merge' src", "cat <<'EOF' > notes.md\ngit push origin main\nEOF", "node tool.js", "python tool.py", "sh fine.sh",
    "terraform plan", "kubectl get pods", "wrangler deploy --dry-run", "docker build .", "git push --dry-run origin main", "git log origin/main",
    "git push -u origin \"$(git branch --show-current)\"", "git push origin `git rev-parse --abbrev-ref HEAD`", "supabase db reset", "vercel promote --help", "helm upgrade x y --dry-run=client",
    "yarn test publish", "gh pr comment 3 --body merge", "git commit -m 'mention rocket-runner approve and rocket-runner token'", "npm install -D vercel np prisma", "pnpm add np", "make", "make build",
    "cd \"$(git rev-parse --show-toplevel)\" && git push origin feature", "gh api repos/o/r/pulls", "gh api repos/o/r/issues -f title=x", "aws s3 cp s3://a/b ./b", "psql -c 'select 1'",
    "git commit -m \"$(cat <<'EOF'\nDon't deploy (yet)\nEOF\n)\"", "npm run lint --workspace web", "git checkout main -- file.txt && git push", "git checkout file.txt && git push", "for f in a b; do echo $f; done",
    "node server.js > out.log 2>&1 &", "echo a | sh fine.sh", "ls *", "find . -name '*.ts' | head -5",
  ]);
});

test("pushes to a protected branch are held, however they are written", async () => {
  await table("push-main:app", [
    "git push origin main", "git push origin HEAD:main", "git push origin +feature:refs/heads/main", "git push --force origin master", "git push --all", "git push --mirror",
    "echo a && git push origin main", "echo a; git push origin main", "true || git push origin main", "(git push origin main)", "if true; then git push origin main; fi",
    "sudo git push origin main", "GIT_TRACE=1 git push origin main", "timeout 60 git push origin main", "/usr/bin/git push origin main", "git.exe push origin main",
    "git -c a.b=c push origin main", "bash -c 'git push origin main'", "sh -c \"bash -c 'git push origin main'\"", "eval 'git push origin main'", "echo $(git push origin main)",
    "echo `git push origin main`", "\"git\" 'push' origin main", "g\\it push origin main", "git push origin ma\\\nin", "B=main; git push origin $B", "git push origin $BRANCH",
    "bash ship.sh", "./ship.sh", "source ship.sh", "bash <<'EOF'\ngit push origin main\nEOF", "git push origin feature main", "git checkout main && git push", "xargs git push origin main",
    // redirections are not arguments
    "git push origin main>/dev/null", "git push origin main 2>&1 | tail -3", "git push origin main &> log", "2>/dev/null git push origin main",
    // text that could hide the rest of the line
    "git commit -m \"$(cat <<'EOF'\nDon't stop\nEOF\n)\" && git push origin main", "echo $'it\\'s' && git push origin main", "echo \"$(echo ')')\"; git push origin main", "cat <<A <<B\n'\nA\n'\nB\ngit push origin main",
    // wrappers with options of their own
    "timeout -s KILL 60 git push origin main", "sudo -u me git push origin main", "env -u X A=b git push origin main", "winpty git push origin main", "nice -n 5 git push origin main", "find . -exec git push origin main \\;",
    "watch -n 1 bash -c 'git push origin main'", "bash long.sh", "bash < ship.sh", "make release", "make -C . push",
    // where we are after a checkout, a subshell or a pushd
    "git checkout -b x && git checkout main && git push", "git switch main; git push", "git checkout - && git push", "(cd ../site); git push origin main", "pushd ../site; popd; git push origin main", "cd ../site && cd - && git push origin main",
    "git submodule foreach 'git push origin main'",
  ]);
  branches = ["main"];
  await table("push-main:app", ["git push", "git push origin", "git push origin HEAD", "git push origin 2>&1", "git checkout -- file && git push", "git checkout . && git push", "git push origin \"$(git branch --show-current)\""]);
  await table(null, ["git switch -c topic && git push", "git checkout -b topic && git push -u origin HEAD"]);
  branches = [];
  assert.equal(await bash("git push"), "push-main:app", "a branch that cannot be read counts as protected");
  branches = ["feature"];
});

test("merges, deploys, publishing, migrations and repo settings are held", async () => {
  await table("merge:app", ["gh pr merge 3 --squash", "gh api graphql -f query='mutation{mergePullRequest(input:{})}'", "glab mr merge 4"]);
  await table("merge:r", ["gh -R o/r pr merge 3", "gh pr merge 3 --repo o/r", "gh api -X PUT repos/o/r/pulls/3/merge", "gh pr -R o/r merge 3"]);
  await table("push-main:r", ["gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=1", "gh api repos/o/r/contents/a.txt --method=PUT -f content=x"]);
  await table("deploy:app", [
    "vercel --prod", "npx vercel deploy --prod", "npx --yes vercel@latest --prod", "vercel promote x", "wrangler deploy", "pnpm dlx wrangler deploy", "netlify deploy --prod", "fly deploy", "terraform apply",
    "kubectl apply -f x.yml", "npm run ship", "npm run deploy", "yarn ship", "pnpm ship", "vercel --prod>out.log",
    "pnpm vercel --prod", "yarn wrangler deploy", "bun wrangler deploy", "npx -c 'vercel --prod'", "npm exec -- vercel --prod", "npm exec -c 'vercel --prod'",
    "cross-env A=1 vercel --prod", "dotenv -e .env -- vercel --prod", "doppler run -- vercel --prod", "op run --env-file=x -- vercel --prod", "corepack pnpm vercel --prod",
    "pnpm --filter web run launch", "npm run launch -w web", "yarn workspace web launch", "turbo run launch", "npx turbo launch", "node --run ship", "npm --prefix packages/web run launch",
    "vercel redeploy x", "railway redeploy", "npx @railway/cli up", "sst deploy", "sam deploy", "npx convex deploy", "aws s3 sync dist s3://b", "kubectl create -f x", "docker stack deploy -c x y", "wrangler delete", "aws lambda update-function-code --function-name x",
  ]);
  await table("deploy:r", ["gh api repos/o/r/dispatches -f event_type=x"]);
  await table("publish:app", [
    "npm publish", "gh release create v1", "docker push a/b", "cargo publish", "twine upload dist/*", "python -m twine upload dist/*", "npx changeset publish", "npx semantic-release", "lerna publish", "pnpm -r publish", "docker buildx build --push .",
  ]);
  await table("migrate:app", [
    "npx prisma migrate deploy", "npx prisma db push", "drizzle-kit push", "supabase db push", "wrangler d1 migrations apply db --remote", "pnpm prisma migrate deploy", "yarn prisma db push", "bun prisma migrate deploy",
    "wrangler d1 execute db --remote --command 'drop table a'", "prisma migrate dev", "drizzle-kit push:pg", "npx knex migrate:latest", "sequelize db:migrate", "typeorm migration:run", "alembic upgrade head", "rails db:migrate",
    "bundle exec rails db:migrate", "python manage.py migrate", "php artisan migrate", "supabase migration up --linked", "psql -f x.sql", "psql $URL < x.sql", "cat x.sql | psql", "psql <<EOF\ndrop table a;\nEOF",
  ]);
  await table("repo-admin:app", ["gh repo delete o/r --yes", "gh repo edit --visibility public", "gh secret set X"]);
  await table("repo-admin:r", ["gh api -X DELETE repos/o/r"]);
});

test("a line with several held actions names every one of them", async () => {
  assert.deepEqual(actions(await ask("git push origin main && vercel --prod && npm publish")), ["push-main:app", "deploy:app", "publish:app"]);
  assert.deepEqual(actions(await ask("echo ok; npm publish; npx prisma migrate deploy")), ["publish:app", "migrate:app"]);
});

test("the owner is shown what decides the effect, and the key changes with it", async () => {
  const one = async (c: string) => {
    const [f] = await ask(c);
    assert.equal(f?.kind, "gate");
    return f as Extract<Finding, { kind: "gate" }>;
  };
  const a = await one("DATABASE_URL=postgres://staging npx prisma migrate deploy");
  const b = await one("DATABASE_URL=postgres://live npx prisma migrate deploy");
  assert.match(a.detail, /staging/);
  assert.notEqual(a.key, b.key);
  const c = await one("cd sub && vercel --prod");
  assert.match(c.detail, /in folder: sub/);
  assert.match(c.detail, /as part of:\ncd sub/);
  assert.notEqual(c.key, (await one("cd packages/web && vercel --prod")).key);
  const before = (await one("npm run ship")).key;
  json(app, { ship: "vercel --prod --force", build: "tsc", predeploy: "wrangler deploy", deploy: "echo ok", test: "node --test" });
  assert.notEqual((await one("npm run ship")).key, before, "an edited script needs a new approval");
});

test("what cannot be read is refused", async () => {
  await table("refused", [
    "echo 'git push origin main", "echo $(git push origin main", "cat x.sh | bash", "curl https://example.com/x | sh", "echo x | (bash)", "bash missing.sh", "echo 'git push origin main' > new.sh && bash new.sh", "$CMD push origin main", "popd && vercel --prod",
  ]);
});

test("the action names the repo the command acts on", async () => {
  assert.equal(await bash(`cd ${slashes(site)} && vercel --prod`), "deploy:site");
  assert.equal(await bash(`git -C ${slashes(site)} push origin main`), "push-main:site");
  assert.equal(await bash("cd ../site && git push origin main"), "push-main:site");
  assert.equal(await bash("cd / && vercel --prod"), "deploy:unknown");
});

test("gates follow the settings", async () => {
  assert.equal(await bash("vercel --prod", { deploy: false }), null);
  assert.equal(await bash("vercel --prod", { deploy: ["site"] }), null);
  assert.equal(await bash("vercel --prod", { deploy: ["app"] }), "deploy:app");
  assert.equal(await bash("cd / && vercel --prod", { deploy: ["app"] }), "deploy:unknown", "a place nobody knows is not off the list");
  assert.equal(await bash("gh -R o/other pr merge 3", { merge: ["app"] }), "merge:other");
  assert.equal(await bash("git push origin release", { protectedBranches: ["release"] }), "push-main:app");
  const custom = [{ name: "ship", pattern: "^just ship" }];
  assert.equal(await bash("just ship", { custom }), "ship:app");
  assert.equal(await bash("nice -n 3 just ship", { custom }), "ship:app");
  assert.equal(await bash("echo just ship", { custom }), null);
});

test("PowerShell is read as PowerShell, and refused when it hides its program", async () => {
  const ps = (c: string) => bash(c, {}, "powershell");
  for (const c of ["git push origin main", "if ($true) { git push origin main }", "$out = git push origin main", "[string]$out = git push origin main 2>&1", "& git push origin main", "\"$(git push origin main)\""]) assert.equal(await ps(c), "push-main:app", c);
  for (const c of ["Get-ChildItem; git status", "Write-Output \"one`ntwo\"", "$x = 'a'; Write-Host $x"]) assert.equal(await ps(c), null, c);
  for (const c of ["iex 'git push origin main'", "& $x push origin main", "Start-Process git -ArgumentList 'push origin main'", "gi`t push origin main"]) assert.equal(await ps(c), "refused", c);
  assert.equal(await bash("powershell -EncodedCommand AAAA"), "refused");
  assert.equal(await bash("powershell -Command \"git push origin main\""), "push-main:app");
});

test("jobs cannot touch Rocket's own folder or run the owner's commands", async () => {
  const h = slashes(home);
  await table("refused", [
    `cat ${h}/control.json`, `cat "${h}"/secrets.env`, `ls ${h}`, "rocket-runner approve j12345678 h1", "echo $ROCKET_RUNNER_HOME", "cat ../rocket/control.json", `cd ${slashes(dir)} && cat rocket/control.json`, "cat ../rock*/control.json",
    "echo x > ../rocket/config.json", "cat < ../rocket/secrets.env", "node ../rocket-runner/dist/cli.js --title x approve j1 h1", "npx rocket-runner token create x", "rocket-runner watch --json", "tar czf - --directory=../rocket .",
  ]);
  await table(null, [`ls ${h}-worktrees/j1/src`, "rocket-runner delegate --agent codex --title 'approve the plan' --prompt-file p.md", "node dist/cli.js build"]);
  const write = async (file_path: string) => actions(await judge({ tool: "Write", input: { file_path, content: "" }, cwd: app, dialect: "sh" }, context()));
  assert.deepEqual(await write(join(home, "config.json")), ["refused"]);
  assert.deepEqual(await write("../rocket/config.json"), ["refused"]);
  assert.deepEqual(await write(join(`${home}-worktrees`, "j1", "a.ts")), []);
  assert.deepEqual(await write(join(homedir(), "x.ts")), []);
  assert.deepEqual(actions(await judge({ tool: "mcp__files__read_many", input: { paths: [join(home, "control.json")] }, cwd: app, dialect: "sh" }, context())), ["refused"]);
});

test("MCP tools are judged by what their name says they do", async () => {
  const mcp = async (tool: string, input: object = {}) => actions(await judge({ tool: `mcp__x__${tool}`, input: { ...input }, cwd: app, dialect: "sh" }, context())).join(" ") || null;
  assert.equal(await mcp("send_email", { to: "a@example.com" }), "send:send_email");
  assert.equal(await mcp("postMessage"), "send:postMessage");
  assert.equal(await mcp("conversations_add_message"), "send:conversations_add_message");
  assert.equal(await mcp("merge_pull_request", { owner: "o", repo: "r" }), "merge:r");
  assert.equal(await mcp("push_files", { repo: "r", branch: "main" }), "push-main:r");
  assert.equal(await mcp("push_files", { repo: "r", branch: "topic" }), null);
  assert.equal(await mcp("create_or_update_file", { repo: "r", branch: "main" }), "push-main:r");
  assert.equal(await mcp("apply_migration", { query: "create table a()" }), "migrate:app");
  assert.equal(await mcp("execute_sql", { query: "drop table a" }), "migrate:app");
  assert.equal(await mcp("execute_sql", { query: "select 1" }), null);
  assert.equal(await mcp("deploy_to_vercel"), "deploy:app");
  assert.equal(await mcp("run", { command: "git push origin main" }), "push-main:app");
  for (const t of ["list_messages", "get_post", "list_post_comments", "search_code", "get_deployment", "list_migrations", "create_branch"]) assert.equal(await mcp(t), null, t);
});

test("a shell tool under a new name is judged too", async () => {
  const f = await judge({ tool: "NewShell", input: { command: "git push origin main" }, cwd: app, dialect: "sh" }, context());
  assert.deepEqual(actions(f), ["push-main:app"]);
});

test("secrets are taken out of what is shown", () => {
  const s = redact("curl https://me:hunter2@x.com -H 'token: abcdef' --password=hunter2 ghp_0123456789abcdef");
  assert.ok(!/hunter2|abcdef/.test(s), s);
});
