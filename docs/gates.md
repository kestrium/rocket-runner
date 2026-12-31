# What the gates hold

The guard reads each command an agent is about to run and holds the ones below. It goes by names, so this list is what it knows. Anything else runs. Add your own with [`gates.custom`](configuration.md#gates).

| Gate | Commands |
|---|---|
| `push-main` | `git push` that updates a protected branch, `--all` and `--mirror`; `gh api` writes to refs or file contents |
| `merge` | `gh pr merge`, `glab mr merge`, `gh api` merges |
| `deploy` | `vercel --prod`, `promote`, `rollback`, `redeploy`, `alias`, `env add` and `rm`; `wrangler deploy`, `delete`, `rollback`, `secret`; `netlify deploy --prod`; deploying commands of Fly, Firebase, Serverless, Amplify, Elastic Beanstalk, CDK, SST, SAM, Convex, gcloud, Railway, Render, Heroku, Azure and Supabase; `aws` commands that create, change or delete, and `aws s3` writes; `terraform`, `tofu` and `pulumi` changes; `kubectl` and `helm` changes; `docker stack deploy`; `gh workflow run` and dispatches |
| `publish` | `npm`, `pnpm`, `yarn` and `bun` publish; `cargo`, `poetry` and `uv` publish; `twine upload`; `gem push`; `changeset`, `lerna`, `semantic-release`, `np`, `release-it`, `goreleaser`; `docker push`; `gh release` and `glab release` |
| `migrate` | changing commands of Prisma, Drizzle, Knex, Sequelize, TypeORM, Alembic, Rails, Django, Laravel, Flyway, Liquibase, dbmate, goose, atlas and migrate; `supabase db push`, and `reset` or `migration up` on a linked project; `wrangler d1` with `--remote`; `psql`, `mysql` and `sqlcmd` when they change data or run a file |
| `repo-admin` | `gh repo` create, edit, delete and the like; `gh secret` and `gh variable`; `gh api` calls that do the same |
| `send` | MCP tools whose name says they send, post, reply or comment |

MCP tools are judged by their names too: `merge_pull_request`, `push_files` to a protected branch, `apply_migration`, `execute_sql` that changes data, `deploy_to_...`, `create_release`, `create_repository`. Tools that read are free.

`--help` and dry runs are free.

## How it reads a line

- Every command on the line counts, wherever it hides: after `&&`, `;` or `|`, in `$( )`, in `bash -c`, behind `sudo`, `env`, `timeout`, `npx`, `dotenv --` or any other program in front.
- It looks into what the command runs: `npm run` scripts in this package or another one of the repo, `make` targets, and shell scripts.
- It follows `cd`, `git -C`, `git checkout` and variables set on the same line.
- Text is not a command. `echo`, `grep`, a commit message or a here-document that goes to a file can say anything.

These are **refused**, with a hint on how to write them so they can be read: a quote or parenthesis that never closes, a shell fed by a pipe, a shell script that is missing or very large, a program name held in a variable when the rest looks like a held action, and PowerShell that hides which program it starts.

These it **cannot see**: what a program in another language does (`python deploy.py`, `node release.js`), what a tool does on its own (a git alias, a hook in the repo), and clicks in a browser.
