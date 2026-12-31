# Settings

Everything lives in one folder: `~/.rocket-runner`, or wherever `ROCKET_RUNNER_HOME` points.

| File | What |
|---|---|
| `config.json` | the settings below |
| `secrets.env` | `NAME=value` lines for keys; never sent anywhere unless a setting names them |
| `owner.json` | the hash of your owner key |
| `connector/`, `state/` | tokens (hashed), jobs and their events |
| `watch-state.json` | what [`rocket-runner watch`](watcher.md) has already announced |

The jobs' worktrees are beside it, in `~/.rocket-runner-worktrees`, since jobs may not touch the folder itself.

Rocket Runner reads the settings when it starts. A misspelled setting, a wrong value or a gate for a repo that does not exist stops the start and says which one. `rocket-runner doctor` checks the rest.

## General

| Setting | Default | |
|---|---|---|
| `name` | the computer's name | how clients see this computer |
| `port` | `4317` | where the connector listens, on this computer only |
| `publicUrl` | none | the https address clients use, without a path |
| `tunnel` | `false` | start a temporary Cloudflare tunnel, like `rocket-runner start --tunnel` |
| `relay` | none | use a connector that runs elsewhere; see [relay.md](relay.md) |
| `allowedOrigins` | grok.com, claude.ai, chatgpt.com | sites whose pages may call the MCP address from a browser. They still need a token. |
| `projectsDir` | `~/projects` | every git repo directly inside it can be used |
| `repos` | none | more repos, by name: `{ "blog": "~/writing/blog" }`. For a repo inside `projectsDir` this name replaces the folder's. |
| `instructions` | none | text added to the start of every job |

## Jobs

| Setting | Default | |
|---|---|---|
| `slots` | `2` | jobs that run at the same time |
| `worktrees` | `"always"` | `"always"`, `"when-busy"` or `"never"`; `"never"` works in your own checkout. Under `"always"` a client cannot ask for anything else. |
| `approvalHours` | `4` | how long an unused approval lasts |
| `stallMinutes` | `45` | a job that shows no sign of life for this long is restarted once, then failed |
| `cleanDays` | `0` | remove worktrees of jobs that ended this many days ago, if their work is committed; the branch stays. `0` leaves that to `rocket-runner clean`. |
| `minFreeDiskGb` | `2` | below this, no new turn starts |
| `maxChildren` | `4` | pieces of work one job may hand to other agents; `0` turns that off |
| `checkpoints` | see below | a second look at long jobs, or `false` |

At a checkpoint, a separate short agent run reads the task and the latest events, and says continue, correct or stop. It counts against your plan.

```json
"checkpoints": { "minutes": [60, 120, 240, 480], "every": 480, "agent": "claude", "model": "haiku" }
```

`minutes` counts active time. After the last one, a checkpoint follows every `every` minutes.

## Agents

```json
"defaultAgent": "claude",
"agents": {
  "claude": { "defaultModel": "sonnet" },
  "codex": { "effort": "high", "models": ["model-a", "model-b"] },
  "other": { "type": "command", "command": ["my-agent", "--model", "{model}"], "allowUnguarded": true }
}
```

| Setting | |
|---|---|
| `type` | `claude`, `codex` or `command`. Not needed for agents named `claude` or `codex`. |
| `command` | the program, when it is not on your PATH; for `command` agents, the program and its arguments |
| `models` | names a client may ask for. An empty list allows any. For Claude it is `opus`, `sonnet`, `haiku` unless you change it. |
| `defaultModel` | used when the client names none; otherwise the agent's own default |
| `args` | extra arguments for Claude Code or Codex |
| `secrets` | variables this agent may see, from `secrets.env` or the environment |
| `permissionMode` | Claude Code only, default `bypassPermissions`: nobody is there to answer its questions, and the guard does the holding |
| `effort` | Codex only: reasoning effort |

Agents see only basic variables such as `PATH` and `HOME`. To use an API key instead of a plan, put `ANTHROPIC_API_KEY=...` in `secrets.env` and set `"secrets": ["ANTHROPIC_API_KEY"]`.

A `command` agent gets the prompt on standard input, and what it prints is the result. `{model}` in its arguments becomes the model's name. It cannot be guarded, so it needs `"allowUnguarded": true`. It also keeps no session: a follow-up message starts it again with the task and its last answer.

## Gates

Each gate is `true` (every repo), `false`, or a list of repos:

```json
"gates": {
  "deploy": ["shop", "blog"],
  "publish": false,
  "protectedBranches": ["main", "release"],
  "custom": [{ "name": "billing", "pattern": "^stripe .*(create|update|delete)", "repos": ["shop"] }]
}
```

The built-in gates are `push-main`, `merge`, `deploy`, `publish`, `migrate`, `repo-admin` and `send`, all `true` by default. [gates.md](gates.md) lists what each one knows. A list names repos as Rocket Runner knows them; a repo it does not know is always held. `protectedBranches` is `main`, `master` and `production` by default. A custom `pattern` is a regular expression, tried on each single command after quotes and variables are worked out.

## Notifications

```json
"notify": { "url": "https://example.com/hook", "on": ["needs_approval", "done", "failed"] }
```

Rocket Runner sends a short JSON message with the job's title, repo, state and held actions, never its prompt, result or commands. If `NOTIFY_KEY` is in `secrets.env`, it is sent as `Authorization: Bearer <key>`. The [Grok Bot guide](grok-bot.md#wake-the-bot-when-a-job-needs-you) uses this. The [watcher](watcher.md) posts its problems to the same address.

Example files are in [`examples/`](../examples).
