// Which commands and MCP tools the built-in gates cover. `docs/gates.md` lists them for people; keep the two together.

const has = (w: string[], ...any: string[]) => any.some((x) => w.includes(x));
const some = (w: string[], re: RegExp) => w.some((x) => re.test(x));

/** Programs worth looking for behind a wrapper, such as `dotenv -- prisma migrate deploy`. */
export const GATED_PROGRAMS = new Set(
  ("git gh glab vercel now wrangler netlify ntl fly flyctl firebase serverless sls amplify eb cdk sst sam convex gcloud railway heroku render az aws " +
    "terraform tofu pulumi kubectl helm docker podman npm pnpm yarn bun npx bunx pnpx cargo poetry uv twine gem changeset semantic-release lerna np release-it goreleaser " +
    "prisma drizzle-kit supabase flyway liquibase knex sequelize sequelize-cli typeorm alembic rails rake dbmate atlas goose migrate psql mysql sqlcmd make turbo nx python python3 php manage.py").split(" "),
);

/** What a `gh api` call changes, by its method and path. */
function ghApi(w: string[]): string | null {
  const text = w.join(" ");
  if (w.includes("graphql")) {
    if (/mergePullRequest|mergeBranch|enablePullRequestAutoMerge/.test(text)) return "merge";
    if (/createCommitOnBranch|updateRefs?\b|deleteRef/.test(text)) return "push-main";
    return /(create|delete|update|archive|transfer)Repository/.test(text) ? "repo-admin" : null;
  }
  const at = w.findIndex((x) => x === "-X" || x === "--method");
  const given = at >= 0 ? w[at + 1] : w.map((x) => /^(?:-X|--method=)([A-Za-z]+)$/.exec(x)?.[1]).find(Boolean);
  const method = (given ?? (some(w, /^(-f|-F|--field|--raw-field|--input)(=|$)|^-[fF]./) ? "POST" : "GET")).toUpperCase();
  if (method === "GET") return null;
  if (/\/pulls\/[^/\s]+\/merge\b|\/merges\b|\/merge-upstream\b/.test(text)) return "merge";
  if (/\/git\/refs|\/contents\//.test(text)) return "push-main";
  if (/\/releases\b/.test(text)) return "publish";
  if (/\/dispatches\b|\/deployments\b|\/pages\/builds\b/.test(text)) return "deploy";
  const path = w.find((x) => /^\/?(repos|orgs|user)\b/.test(x)) ?? "";
  return /^\/?repos\/[^/]+\/[^/]+\/?$/.test(path) || /\/(secrets|variables|collaborators|protection|rulesets|hooks|keys|transfer|invitations|teams)\b|^\/?(orgs|user)\/([^/]+\/)?repos/.test(path) ? "repo-admin" : null;
}

function gh(all: string[]): string | null {
  const w = all[0] === "api" ? all : all.filter((x) => !x.startsWith("-"));
  switch (w[0]) {
    case "pr": return w[1] === "merge" ? "merge" : null;
    case "api": return ghApi(w.slice(1));
    case "release": return has(w.slice(1, 2), "create", "upload", "edit", "delete") ? "publish" : null;
    case "repo": return has(w.slice(1, 2), "delete", "edit", "archive", "unarchive", "rename", "create", "sync", "deploy-key") ? "repo-admin" : null;
    case "secret":
    case "variable": return has(w.slice(1, 2), "set", "delete", "remove") ? "repo-admin" : null;
    case "workflow": return w[1] === "run" ? "deploy" : null;
    default: return null;
  }
}

/** The repo named in a `gh` call, when it is not the one in the current folder. */
export function ghTarget(words: string[]): string | null {
  const at = words.findIndex((w) => w === "-R" || w === "--repo");
  const named = at >= 0 ? words[at + 1] : words.map((w) => /^(?:-R|--repo=)(.+)$/.exec(w)?.[1]).find(Boolean);
  const path = words.includes("api") ? words.map((w) => /^\/?repos\/[^/]+\/([^/\s?]+)/.exec(w)?.[1]).find((x) => x && !x.startsWith("{")) : undefined;
  return named?.split("/").at(-1) ?? path ?? null;
}

/** What a plain command does, by gate name. Pushes with git are worked out in the guard, since they need git's state. */
export function builtInGate(p: string, all: string[]): string | null {
  // Help and trial runs change nothing.
  if (has(all, "--help") || some(all, /^--(dry-?run|dryrun)(=(?!none|false).*)?$/)) return null;
  const w = p === "gh" || p === "glab" ? all.filter((x, i) => !/^(-R|--repo|--hostname)($|=)|^-R./.test(x) && !/^(-R|--repo|--hostname)$/.test(all[i - 1] ?? "")) : all;
  const v = w.filter((x) => !x.startsWith("-"));
  const deploys = (...verbs: string[]) => (has(v, ...verbs) ? "deploy" : null);
  switch (p) {
    case "gh": return gh(w);
    case "glab": return w[0] === "mr" && w[1] === "merge" ? "merge" : w[0] === "release" && has(w, "create", "delete", "upload") ? "publish" : w[0] === "repo" && has(w, "delete", "create", "transfer") ? "repo-admin" : null;
    case "vercel":
    case "now":
      if (has(v.slice(0, 1), "ls", "list", "inspect", "logs", "whoami", "pull", "build")) return null;
      return has(v.slice(0, 3), "promote", "rollback", "redeploy") || (v[0] === "alias" && !has(v, "ls", "list")) || (v[0] === "env" && has(v, "add", "rm")) || some(w, /^--prod(uction)?(=|$)|^--target=production$/) || (has(w, "--target") && has(w, "production"))
        ? "deploy" : null;
    case "wrangler":
      if (has(w, "--remote") && ((has(v, "migrations") && has(v, "apply")) || (v[0] === "d1" && v[1] === "execute"))) return "migrate";
      return has(v.slice(0, 1), "deploy", "publish", "rollback", "delete") || (v[0] === "pages" && v[1] === "deploy") || (v[0] === "versions" && v[1] === "deploy") || (v[0] === "secret" && has(v, "put", "delete", "bulk")) ? "deploy" : null;
    case "netlify":
    case "ntl": return has(v, "deploy") && has(w, "--prod", "-p") ? "deploy" : null;
    case "fly":
    case "flyctl":
    case "firebase":
    case "serverless":
    case "sls":
    case "amplify":
    case "eb":
    case "cdk":
    case "sst":
    case "sam":
    case "convex":
    case "gcloud":
    case "railway":
    case "render": return deploys("deploy", "up", "publish", "push", "redeploy", "remove", "destroy", "rollback");
    case "heroku": return deploys("container:release", "releases:rollback", "pipelines:promote", "run");
    case "az": return deploys("deploy", "deployment", "up", "create", "delete");
    case "aws":
      if (has(v.slice(0, 2), "s3")) return has(v, "rm") || (has(v, "sync", "cp", "mv") && v.at(-1)!.startsWith("s3:")) ? "deploy" : null;
      return some(v.slice(1, 4), /^(deploy|create|update|delete|put|publish|execute|start|run)\b/) ? "deploy" : null;
    case "terraform":
    case "tofu":
    case "pulumi": return deploys("apply", "destroy", "up", "import");
    case "kubectl": return has(v, "status", "history") ? null : deploys("apply", "create", "delete", "replace", "patch", "scale", "set", "rollout", "edit", "drain");
    case "helm": return deploys("install", "upgrade", "uninstall", "rollback");
    case "docker":
    case "podman": return v[0] === "stack" && has(v, "deploy", "rm") ? "deploy" : has(v.slice(0, 2), "push") || has(w, "--push") ? "publish" : null;
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": return has(v, "publish", "unpublish", "deprecate") && !has(v.slice(0, 1), "run", "run-script", "test", "t", "start", "exec", "install", "i", "add", "why") ? "publish" : null;
    case "cargo":
    case "poetry":
    case "uv": return v[0] === "publish" ? "publish" : null;
    case "twine": return v[0] === "upload" ? "publish" : null;
    case "gem": return v[0] === "push" ? "publish" : null;
    case "changeset":
    case "lerna": return has(v, "publish") ? "publish" : null;
    case "semantic-release":
    case "np":
    case "release-it": return "publish";
    case "goreleaser": return has(v, "release") && !has(w, "--snapshot", "--skip=publish") ? "publish" : null;
    case "prisma": return (v[0] === "migrate" && has(v, "deploy", "reset", "dev", "resolve")) || (v[0] === "db" && has(v, "push", "execute")) ? "migrate" : null;
    case "drizzle-kit": return some(v, /^(push|migrate)(:|$)/) ? "migrate" : null;
    case "supabase":
      if (v[0] === "db" ? has(v, "push") || (has(v, "reset") && some(w, /^--(linked|db-url)/)) : v[0] === "migration" && has(v, "up", "repair") && some(w, /^--(linked|db-url)/)) return "migrate";
      return deploys("deploy");
    case "flyway":
    case "liquibase": return some(v, /^(migrate|update|clean|rollback)/) ? "migrate" : null;
    case "knex": return some(v, /^(migrate:(latest|up|down|rollback)|seed:run)$/) ? "migrate" : null;
    case "sequelize":
    case "sequelize-cli": return some(v, /^db:(migrate|drop|seed)/) ? "migrate" : null;
    case "typeorm": return some(v, /^(migration:(run|revert)|schema:(sync|drop))$/) ? "migrate" : null;
    case "alembic": return has(v, "upgrade", "downgrade", "stamp") ? "migrate" : null;
    case "rails":
    case "rake": return some(v, /^db:(migrate|rollback|reset|drop|schema:load|seed)/) ? "migrate" : null;
    case "python":
    case "python3": return some(v, /(^|[\\/])manage\.py$/) && has(v, "migrate", "flush") ? "migrate" : null;
    case "manage.py": return has(v, "migrate", "flush") ? "migrate" : null;
    case "php": return v.some((x) => /(^|\/)artisan$/.test(x)) && some(v, /^(migrate|db:)/) ? "migrate" : null;
    case "dbmate":
    case "goose": return has(v, "up", "down", "migrate", "rollback", "drop", "reset") ? "migrate" : null;
    case "atlas": return has(v, "apply") ? "migrate" : null;
    case "migrate": return some(w, /^-(-)?(database|path|source)/) ? "migrate" : null;
    case "psql":
    case "mysql":
    case "sqlcmd": return changesData(w.join(" ")) || some(w, /^(-f|--file|-i)/) ? "migrate" : null;
    default: return null;
  }
}

/** Whether SQL does more than read. */
export function changesData(sql: string): boolean {
  return /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|replace)\b/i.test(sql);
}

const READS = new Set("get list read search fetch find query describe check view show count lookup browse retrieve download preview".split(" "));

/**
 * What an MCP tool does, by the words of its name. Names are all there is to go by, so this covers the plain ones.
 * `branch` is set when the call names one, since writing to a feature branch is everyday work.
 */
export function toolGate(name: string, input: Record<string, unknown>): { gate: string; branch?: string } | null {
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
  const is = (...any: string[]) => any.some((x) => words.includes(x));
  const sql = ["query", "sql", "statement"].map((k) => input[k]).find((x) => typeof x === "string") as string | undefined;
  if (is("sql", "query") && sql !== undefined) return changesData(sql) ? { gate: "migrate" } : null;
  if (READS.has(words[0] ?? "")) return null;
  if (is("migration", "migrations", "migrate") && !is("list", "get")) return { gate: "migrate" };
  if (is("merge")) return { gate: "merge" };
  if (is("deploy", "redeploy", "promote", "rollback") || (is("deployment") && is("create"))) return { gate: "deploy" };
  if (is("release", "publish") && !is("post")) return { gate: "publish" };
  if (is("push") || (is("file", "files", "ref") && is("create", "update", "delete") && typeof input.repo === "string")) {
    return { gate: "push-main", ...(typeof input.branch === "string" ? { branch: input.branch } : {}) };
  }
  if (is("repository", "repo") && is("create", "delete", "fork", "update", "transfer", "archive")) return { gate: "repo-admin" };
  if (is("send", "reply", "forward", "post", "tweet", "invite") || (is("message", "messages", "email", "comment") && is("add", "create"))) return { gate: "send" };
  return null;
}
