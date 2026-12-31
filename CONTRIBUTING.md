# Contributing

Bug reports and small, focused pull requests are welcome. For something larger, open an issue first so we can agree on the shape.

## Get going

```sh
npm install
npm test
npm run typecheck
node src/cli.ts --help
```

Node runs the TypeScript directly, so there is no build step while you work. To try a change without touching your real setup, set `ROCKET_RUNNER_HOME` to an empty folder. The tests use a stand-in for the agent and cost nothing.

## Where things are

| Path | What |
|---|---|
| `src/contract.ts` | what the runner and the connector say to each other |
| `src/connector/` | the MCP endpoint, sign-in, console and queue. Web standards only: it also runs on Cloudflare Workers |
| `src/runner/` | jobs, the guard, agents, the health watcher |
| `src/runner/agents/` | one file per kind of agent |
| `src/node/`, `src/cli.ts` | the server and the commands |

## What we look for

- **No runtime dependencies.** This program runs commands on people's computers, so it should be possible to read all of it.
- **The guard fails closed.** Shell it should be able to read, but reads wrongly, is a bug. Send the command as a test in `test/guard.test.ts`; if it is serious, see [SECURITY.md](SECURITY.md) first.
- **Everyday commands stay free.** A gate that holds harmless commands gets switched off. Add those to the first test in the same file. A new gated tool goes into `src/runner/gates.ts` and [docs/gates.md](docs/gates.md).
- **Windows, macOS and Linux all work.**
- **A test for each change in behaviour**, and the docs in the same pull request.

## A new agent

Implement `Agent` from `src/runner/agents/types.ts` and add it to `index.ts`. Set `guarded` to true only when the agent asks the hook before every action and stops if the hook fails.

By contributing you agree that your work is licensed under the [MIT License](LICENSE).
