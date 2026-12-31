# Rocket Runner

Drive Claude Code, Codex or any command line coding agent on your own desktop, from your phone or your chat agent.

## The problem

Your desktop has the repos, the toolchains and the signed-in coding agents. You are somewhere else. The usual ways to close that gap are bad: open a port to your home network, or hand a chat bot a remote shell and hope.

Rocket Runner is the middle path. A chat agent (Grok Bot, Duet, Hermes or any MCP client) asks for a job. A real coding agent does it on your computer, in its own branch. When it wants to push to main, merge, deploy or migrate a database, it stops, and you decide on the exact command.

- **Real coding agents.** Jobs run through the command line tools you already use, with your own sign-in.
- **Jobs that keep going.** They survive restarts, wait out usage limits and take follow-ups.
- **Approval gates.** An approval covers one exact call, once, and expires.
- **No open inbound ports.** You reach it through an outbound tunnel or a relay.
- **Quiet until something breaks.** A health watcher speaks only when there is a problem.
- **Small enough to read.** TypeScript, one Node process, no runtime dependencies.

## How it fits together

```mermaid
flowchart LR
  subgraph clients [MCP clients]
    G[Grok Bot]
    D[Duet or Hermes]
    C[Any MCP client]
  end
  T[Outbound tunnel or relay]
  subgraph home [Your computer]
    direction TB
    M[MCP, sign-in, console]
    subgraph runner [Rocket Runner]
      Q[Queue and slots]
      W[Git worktrees]
      S[Guard]
      H[Watcher]
    end
    A[Claude Code, Codex or another CLI agent]
    M --> Q --> W --> A
    A -- "may I run this?" --> S
    H -. checks .-> runner
  end
  G & D & C -- HTTPS --> T
  M -- "connects out" --> T
  O[You] -- "approve or deny" --> T
  H -- "problems only" --> O
```

## Safety model

- **Approval gates.** Pushes to protected branches, merges, deploys, publishing, migrations, repo settings and outbound messages are held. See [docs/gates.md](docs/gates.md) for every command the guard knows.
- **Single-use, exact-command approvals.** You approve the line you were shown, in that folder, on those files, for one turn. The one exception: a client you gave approval rights may pre-approve an action when it starts a job.
- **Approving is off by default.** A connected chat agent can report a held action but cannot allow it unless you ticked that permission.
- **Untrusted data is fenced.** Text written by jobs, repos and other agents is returned under an `untrusted` key, and clients are told it is data, not instructions.
- **Outbound only.** The server listens on `127.0.0.1`. A public address exists only if you set up a tunnel or relay, and every call needs a token.
- **Honest limits.** This is not a sandbox. A job runs with your user's rights, and a program it writes can do things the guard never sees. Read [SECURITY.md](SECURITY.md) before you give it anything you cannot afford to lose.

## Quickstart

You need [Node](https://nodejs.org) 22.18 or newer, git, and [Claude Code](https://code.claude.com/docs) or [Codex](https://developers.openai.com/codex/cli), installed and signed in. The steps are the same in PowerShell, Terminal and a Linux shell.

**1. Install**

```sh
git clone https://github.com/kestrium/rocket-runner.git
cd rocket-runner
npm install
npm link
```

`npm install` also builds. If `npm link` is refused for permissions, use `node dist/cli.js` wherever this page says `rocket-runner`.

**2. Set up.** Name the folder that holds your git repos. This prints your owner key once, so save it in a password manager.

```sh
rocket-runner init --projects ~/projects
rocket-runner doctor
```

**3. Start it.** For a first try, a temporary Cloudflare tunnel needs [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) and no account:

```sh
rocket-runner start --tunnel
```

It prints an MCP address ending in `/mcp`. That address changes on every start; see [a permanent address](#a-permanent-address). A client on the same computer needs no tunnel: run `rocket-runner start`.

**4. Connect a client.** Add the address as a remote MCP server. A page opens where you choose what it may do and enter your owner key. [The Grok Bot guide](docs/grok-bot.md) has each step. For clients that send a header instead, run `rocket-runner token create my-client`.

**5. Try it.**

> Which repos can you see on my computer? Start a job in one of them that reads the code and suggests three small fixes.

## The life of a job

1. **Queue.** `job_start` returns at once. The job waits for one of your `slots` (2 by default), longest waiting first.
2. **Worktree.** It gets its own git worktree and `rocket/<job>` branch, so your checkout stays yours.
3. **Run.** The agent works. Every command passes the guard first.
4. **Hold.** A gated command stops and waits. Decide in the console at `/console` (works on a phone), with `rocket-runner approve <job> <hold>`, or from a client you allowed to approve.
5. **Park and resume.** A usage limit parks the job until the limit resets, then it goes on. So does a restart of the runner.
6. **Checkpoints.** Long jobs get a second look: a short separate run says continue, correct or stop.
7. **Follow up.** `job_message` adds a correction, queued or interrupting. `job_diff` shows the changes.
8. **Clean up.** `rocket-runner clean` removes old worktrees whose work is committed. Branches stay.

## The watcher

```sh
rocket-runner watch
```

Silent and exit 0 when healthy. Otherwise it names the problem, calls your notify webhook once per cooldown, and exits 1. It catches a runner that is down, a stalled queue, low disk, approvals left waiting and newly failed jobs.

Schedule it every 5 minutes:

```sh
# cron
*/5 * * * * /usr/local/bin/node /path/to/rocket-runner/dist/cli.js watch
```

[docs/watcher.md](docs/watcher.md) has the Task Scheduler and launchd versions, the thresholds and the webhook format.

## Tools

| Tool | What it does |
|---|---|
| `host_status` | connected computers, ready agents and models, free slots, alerts |
| `repos_list` | repos a job can run in |
| `job_start` | start a job in a repo |
| `job_list` | recent and active jobs |
| `job_status` | one job in full, can wait for a change |
| `job_events` | what a job did |
| `job_diff` | what a job changed |
| `job_message` | follow up or correct |
| `job_cancel` | stop a job |
| `jobs_digest` | what changed since a time, for check-ins |
| `holds_list` | actions waiting for you |
| `job_approve` | approve or deny one held action |
| `handoff_send` | pass a message to another connected agent |
| `handoff_read` | read your inbox or what you sent |
| `handoff_ack` | mark a message received |

The handoff tools let several chat agents share one runner and coordinate. A handoff is never your approval for anything.

**Shared memory** is a separate concern, so there are no notes tools here. Connect a notes or memory MCP server to the same client, next to Rocket Runner.

## Settings

Settings are in `~/.rocket-runner/config.json`, or wherever `ROCKET_RUNNER_HOME` points. Start from [examples/config.example.json](examples/config.example.json). [docs/configuration.md](docs/configuration.md) lists every setting.

## A permanent address

Rocket Runner listens on `127.0.0.1:4317`. Anything that forwards HTTPS to that port works. Put the address in `publicUrl` and restart.

- **Tailscale Funnel:** run `tailscale funnel --bg 4317`, then set `"publicUrl": "https://<machine>.<tailnet>.ts.net"`.
- **A named Cloudflare tunnel** on your own domain, pointed at `http://localhost:4317`.
- **[A relay](docs/relay.md)** on a small server or Cloudflare Workers, for several computers or an address that answers while they sleep.

`rocket-runner service` prints what to add so it starts when you sign in, on Windows, macOS and Linux. A computer that sleeps runs no jobs.

## Good to know

- Jobs use your own Claude Code or Codex sign-in and count against your plan. Check that its terms cover this use. An API key works too: see `secrets` in the [settings](docs/configuration.md#agents).
- Rocket Runner is an independent project. It is not made or endorsed by the makers of Grok, Claude Code or Codex.
- It is at version 0.1. Settings may still change between minor versions.

## License

[MIT](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) to help.
