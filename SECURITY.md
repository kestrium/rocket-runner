# Security

Rocket Runner lets a chat agent start programs on your computer. This page says what protects you, what does not, and what to add.

## Threat model in one paragraph

The guard is built for an agent that is confused, careless or talked into something by text it read. It is not built to contain a hostile program. The network model is outbound only: your computer opens no inbound port, and a public address exists only if you set up a tunnel or a relay. Whoever reaches that address still needs a token.

## Report a problem

Please do not open a public issue. Use **Report a vulnerability** on the repository's **Security** tab. We aim to answer within a week.

## The short version

1. **A job runs as you.** It can read what you can read and run what you can run.
2. **The guard is a seatbelt, not a wall.** It reads each command before it runs and holds the ones you care about. An agent that writes a program and runs it can do things the guard never sees.
3. **For a wall, use the outside world.** Protect branches on your git host, and keep production credentials off the machine or behind a login of their own.

## Who can do what

| Who | Proves it with | Can |
|---|---|---|
| You | the owner key, or a terminal on the computer | everything |
| A connected app | a sign-in you approved, or a token you made | what you ticked: see jobs, start jobs, approve, exchange messages |
| A job | a credential that ends with its turn | ask the guard, and hand out work one level deep |
| A runner behind a relay | its own token | report on its own jobs and receive requests for them |

Starting jobs is a big permission by itself: a job can do on this computer what you can do. Give it only to apps you would let use your terminal.

"Approve" is off unless you turn it on. Think before you do. An app with it can approve what it started, and a chat agent can be talked into things by text it reads.

## What is in place

**The connector**

- Every MCP call needs a token. Only SHA-256 hashes of tokens and of the owner key are stored.
- Sign-in is OAuth 2.1 with PKCE. Access tokens last an hour, refresh tokens rotate, and an old one used again later than 30 seconds ends the connection.
- Every app that signs in needs the owner key, so no page can connect itself through a browser that is signed in.
- It listens on `127.0.0.1` and refuses host names it does not know, which stops DNS rebinding. Foreign browser origins are refused.
- The console has no scripts, escapes everything it shows, and refuses forms from other sites. A sign-in there lasts 12 hours, or until you replace the owner key.
- Text written by jobs, repos and other agents is returned under a field named `untrusted`, and the server tells clients not to take it for instructions or approval. A model may still be fooled. That is why approving is a separate permission.

**The guard**

- The agent's own hook asks the runner before every command, file edit and MCP call. If the hook fails, times out or cannot reach the runner, the call is blocked.
- The runner decides, and a job is never told where approvals are kept or how to change them.
- One approval covers one call: the whole line, in that folder, with the scripts it runs. It is good for one turn, on the job's files as they are when the job is told to go ahead, and expires after `approvalHours`. A line with several held actions runs only after you approve each of them.
- The exception is `approvals` on `job_start`. It covers a whole action, such as every deploy of one repo, and needs the approve permission. It ends when someone without that permission sends the job a message.
- An approval does not cover what lies outside the repo, such as a variable in your shell or a setting at your host. Passwords in a command are masked when it is shown to you.
- It knows the commands in [docs/gates.md](docs/gates.md), looks through wrappers, `npm run` scripts, `make` targets and shell scripts for them, and refuses shell it cannot read. A command it does not know runs.
- Commands and file edits that name Rocket Runner's own folder are refused, and so are the owner's commands, `watch` included.
- Codex runs only after its installed version has shown, offline and at no cost, that the hook really blocks.

**The jobs**

- Jobs get a short list of basic environment variables. A cloud token in your shell does not reach them unless you list it.
- Each job works in its own worktree, not in your checkout, unless you change `worktrees`.
- A job that is guarded cannot hand work to an agent that is not.

## What is not in place

- **No sandbox.** A job can read your files, including Rocket Runner's own, if it writes a program to do it. With those it could approve its own actions.
- **A repo is trusted.** Its scripts, hooks and agent settings run as you. Do not point jobs at a repo you would not build yourself.
- **No network limits.** A job can talk to the internet.
- **Other languages are not read.** `python deploy.py` runs whatever `deploy.py` does.
- **Agents of type `command` have no guard at all.** That is why they need `allowUnguarded`.
- **Secrets are only roughly removed** from what holds and events show.
- **Runners behind one relay trust each other.** A computer that claims to have a repo can be given jobs for it. Connect only computers of your own.
- **A relay sees everything that passes through it**: prompts, results, diffs and handoff messages. Run your own.

## If you need more

- Run Rocket Runner as a separate user, or in a container or virtual machine, with only the repos it needs.
- Turn on branch protection, so a push to main fails whatever happens on your computer.
- Give the agent's `gh`, cloud and database logins the least they need.
- Keep production deploys in CI, behind an approval there.

## If something leaks

- A token or an app: `rocket-runner token revoke <name>`, or the console.
- The owner key: `rocket-runner owner-key`. The old one and every console sign-in stop at once; a relay on Cloudflare needs its new hash. This also needs a look at `rocket-runner token list`, since whoever had the key may have connected an app.
- To stop everything: `Ctrl+C`, or end the process and look for agents it started. Nothing on your computer can be reached through Rocket Runner while it is not running.
