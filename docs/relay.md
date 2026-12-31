# A relay

Normally the connector runs on the same computer as your jobs. Run it elsewhere instead when you want one address for several computers, or an address that answers while they sleep: job lists and results stay readable, and new jobs are refused with "offline".

```mermaid
flowchart LR
  G[Grok Bot] --> R[Relay]
  D1[Desktop] -- "calls out, waits for work" --> R
  D2[Laptop] -- "calls out, waits for work" --> R
```

Your computers call the relay, never the other way round, so they need no tunnel. The relay sees prompts, results, diffs and handoff messages. Run your own, on something you trust.

## On a server

With Rocket Runner installed there, and something in front of it that serves https:

```sh
rocket-runner init
```

Set `"publicUrl": "https://rocket.example.com"` in its `config.json`, then:

```sh
rocket-runner relay
```

It listens on `127.0.0.1:4317`. Use `--host 0.0.0.0` only when the https proxy runs on another machine.

## On Cloudflare Workers

1. Run `rocket-runner owner-key` on your computer and save the key. `rocket-runner owner-key --hash` prints its hash.
2. In `deploy/cloudflare/wrangler.jsonc`, set `name` and `PUBLIC_URL` to the address the Worker will have.
3. In that folder, run:

   ```sh
   npx wrangler deploy
   npx wrangler secret put OWNER_KEY_HASH
   ```

The Worker keeps everything in one Durable Object. A waiting runner keeps it awake, so look at Cloudflare's current pricing for Durable Object duration.

## Connect a computer

1. Make a token for it, in the relay's console at `/console` or on the server:

   ```sh
   rocket-runner token create desktop --runner
   ```

2. On the computer, put it in `~/.rocket-runner/secrets.env`:

   ```
   RELAY_TOKEN=rkd_...
   ```

3. Set `"relay": "https://rocket.example.com"` in its `config.json` and run `rocket-runner start`.

Clients connect to the relay's address. When two computers have the same repo, a new job goes to the one with more free slots, unless the client names a computer. Any connected computer can say it has a repo, so connect only your own.
