// The whole thing: the real server, a real MCP client in both protocol generations, a fake agent, a relay.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { HOOK, newOwnerKey, ownerCommand, startApp } from "../src/node/app.ts";
import { hookWorks } from "../src/node/doctor.ts";
import { watch } from "../src/node/watch.ts";
import { workspace } from "./helpers.ts";

const drops: (() => unknown)[] = [];
after(async () => {
  for (const d of drops.reverse()) await d();
});

async function client(url: string, token: string, modern: boolean) {
  const c = new Client({ name: "test", version: "1" }, modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  drops.push(() => c.close());
  return async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    if (r.isError) throw new Error(r.content[0]!.text);
    return JSON.parse(r.content[0]!.text);
  };
}

async function waitFor(call: Awaited<ReturnType<typeof client>>, id: string, state: string) {
  for (let i = 0; i < 20; i++) {
    const s = await call("job_status", { id, waitSeconds: 5 });
    if (s.job.state === state) return s;
  }
  throw new Error(`never ${state}`);
}

test("from an MCP client to an agent and back, with an approval in the middle", async () => {
  const w = workspace();
  drops.push(w.drop);
  await newOwnerKey(w.cfg.home);
  const { token } = await ownerCommand(w.cfg.home, "token.create", { name: "grok", scopes: ["jobs:read", "jobs:write", "approve"] });
  const app = await startApp({ cfg: w.cfg, secrets: {}, log() {} });
  drops.push(app.stop);
  await assert.rejects(startApp({ cfg: w.cfg, secrets: {}, log() {} }), /already running/);
  const call = await client(app.url!, token, true);
  assert.deepEqual((await call("repos_list")).repos, [{ name: "app", dirty: false, untrusted: { branch: "main" } }]);
  const { job } = await call("job_start", { title: "ship it", repo: "app", prompt: "RUN=git push origin main" });
  const s = await waitFor(call, job.id, "needs_approval");
  const { holds } = await call("holds_list");
  assert.equal(holds[0].untrusted.detail, "git push origin main");
  await call("job_approve", { id: job.id, hold: holds[0].hold });
  const done = await waitFor(call, job.id, "done");
  assert.equal(done.job.untrusted.result, "ran git push origin main");
  assert.ok(s.events.length > 0);

  const old = await client(app.url!, token, false);
  assert.equal((await old("job_list")).count, 1);
  assert.equal((await ownerCommand(w.cfg.home, "status")).jobs.length, 1);

  // A page that points its own host name at this computer gets nothing.
  const status = await new Promise((resolve) => request({ port: app.port!, path: "/healthz", headers: { host: "evil.example.com" } }, (r) => resolve(r.statusCode)).end());
  assert.equal(status, 421);
});

test("a runner behind a relay", async () => {
  const r = workspace({ publicUrl: "http://localhost:1" });
  const w = workspace();
  drops.push(r.drop, w.drop);
  await newOwnerKey(r.cfg.home);
  const relay = await startApp({ cfg: r.cfg, secrets: {}, log() {}, relayOnly: true });
  drops.push(relay.stop);
  const at = `http://localhost:${relay.port}`;
  const { token } = await ownerCommand(r.cfg.home, "token.create", { name: "desk", kind: "runner" });
  const { token: app } = await ownerCommand(r.cfg.home, "token.create", { name: "grok" });
  const runner = await startApp({ cfg: { ...w.cfg, relay: at }, secrets: { RELAY_TOKEN: token }, log() {} });
  drops.push(runner.stop);
  const call = await client(at, app, true);
  const { job } = await call("job_start", { title: "t", repo: "app", prompt: "hi" });
  assert.equal((await waitFor(call, job.id, "done")).job.untrusted.result, "done");
});

test("the hook blocks when it should", async () => {
  assert.equal(await hookWorks(HOOK), null);
});

test("watch is silent against a healthy running runner", async () => {
  const w = workspace();
  drops.push(w.drop);
  await newOwnerKey(w.cfg.home);
  const app = await startApp({ cfg: w.cfg, secrets: {}, log() {} });
  drops.push(app.stop);
  // The command reads the settings from the folder; the port is the one the server really got.
  writeFileSync(join(w.cfg.home, "config.json"), JSON.stringify({ port: app.port, projectsDir: w.cfg.projectsDir }));
  const lines: string[] = [];
  assert.equal(await watch({ home: w.cfg.home, out: (l) => lines.push(l), thresholds: { minDiskGb: 0 } }), 0);
  assert.deepEqual(lines, []);
});
