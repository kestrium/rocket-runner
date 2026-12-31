import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { watch } from "../src/node/watch.ts";
import { evaluateWatch } from "../src/runner/watch.ts";
import type { WatchInput, WatchJob } from "../src/runner/watch.ts";
import { tempDir } from "./helpers.ts";

const NOW = Date.parse("2026-05-01T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const job = (over: Partial<WatchJob> = {}): WatchJob => ({ id: "jaaaaaaaaaa", title: "fix it", repo: "app", state: "done", updatedAt: ago(1), holds: [], ...over });
const check = (over: Partial<WatchInput> = {}) => evaluateWatch({ reachable: true, jobs: [job()], freeDiskGb: 100, now: NOW, ...over });
const kinds = (r: ReturnType<typeof evaluateWatch>) => r.problems.map((p) => p.kind);

test("healthy means no problems and nothing to announce", () => {
  const r = check();
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.notifyProblems, []);
});

test("a runner that is down is a problem, and its queue is not reported on top", () => {
  const r = check({ reachable: false, healthError: "connection refused", jobs: [job({ state: "queued", updatedAt: ago(30) })] });
  assert.deepEqual(kinds(r), ["unreachable"]);
  assert.match(r.problems[0]!.message, /connection refused/);
});

test("a queue stalls only when nothing runs for longer than the limit", () => {
  const queued = job({ id: "jbbbbbbbbbb", state: "queued", updatedAt: ago(6) });
  assert.deepEqual(kinds(check({ jobs: [queued] })), ["stalled-queue"]);
  assert.equal(check({ jobs: [queued, job({ state: "running" })] }).ok, true);
  assert.equal(check({ jobs: [{ ...queued, updatedAt: ago(4) }] }).ok, true);
  assert.equal(check({ jobs: [{ ...queued, queuedAt: NOW - 60_000 }] }).ok, true);
  assert.equal(check({ jobs: [queued], thresholds: { stallMinutes: 10 } }).ok, true);
});

test("low disk space", () => {
  assert.deepEqual(kinds(check({ freeDiskGb: 19.9 })), ["low-disk"]);
  assert.equal(check({ freeDiskGb: 19.9, thresholds: { minDiskGb: 10 } }).ok, true);
  assert.equal(check({ freeDiskGb: null }).ok, true);
});

test("an approval that waits too long", () => {
  const held = (minutes: number) => job({ state: "needs_approval", holds: [{ id: "h1", action: "deploy:app", at: ago(minutes) }] });
  assert.equal(check({ jobs: [held(59)] }).ok, true);
  const r = check({ jobs: [held(61)] });
  assert.deepEqual(kinds(r), ["held"]);
  assert.match(r.problems[0]!.message, /61 minutes.*deploy:app/);
});

test("only failures since the last check are reported", () => {
  const old = job({ state: "failed" });
  const first = check({ jobs: [old] });
  assert.equal(first.ok, true);
  const fresh = job({ id: "jccccccccccc", state: "failed", updatedAt: ago(0.5) });
  const second = check({ jobs: [old, fresh], state: first.nextState });
  assert.deepEqual(kinds(second), ["failed"]);
  assert.match(second.problems[0]!.message, /jccccccccccc/);
  assert.equal(check({ jobs: [old, fresh], state: second.nextState }).ok, true);
  // It failed again after a retry.
  assert.deepEqual(kinds(check({ jobs: [{ ...fresh, updatedAt: ago(0) }], state: second.nextState })), ["failed"]);
});

test("unreadable jobs do not reset what was already seen", () => {
  const first = check({ jobs: [job({ state: "failed" })] });
  const blind = check({ jobs: null, state: first.nextState });
  assert.equal(first.nextState.seenUntil, ago(1));
  assert.equal(blind.nextState.seenUntil, ago(1));
});

test("an old failure that only jobs.json still lists is not news when the runner goes down", () => {
  const first = check({ jobs: [job()] });
  const down = check({ reachable: false, jobs: [job(), job({ id: "jddddddddddd", state: "failed", updatedAt: ago(9000) })], state: first.nextState });
  assert.deepEqual(kinds(down), ["unreachable"]);
});

test("a problem is announced once per cooldown, and again after it clears", () => {
  const first = check({ freeDiskGb: 1 });
  assert.equal(first.notifyProblems.length, 1);
  const soon = check({ freeDiskGb: 1, state: first.nextState, now: NOW + 59 * 60_000 });
  assert.equal(soon.ok, false);
  assert.deepEqual(soon.notifyProblems, []);
  const later = check({ freeDiskGb: 1, state: soon.nextState, now: NOW + 60 * 60_000 });
  assert.equal(later.notifyProblems.length, 1);
  const cleared = check({ state: later.nextState, now: NOW + 61 * 60_000 });
  assert.deepEqual(cleared.nextState.alerted, {});
  assert.equal(check({ freeDiskGb: 1, state: cleared.nextState, now: NOW + 62 * 60_000 }).notifyProblems.length, 1);
});

/** A Rocket folder whose runner is not running, with a webhook that records what it gets. */
async function setup(status: () => number = () => 200) {
  const { dir, drop } = tempDir();
  const got: any[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push(JSON.parse(body));
      res.writeHead(status()).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  mkdirSync(join(dir, "state"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ projectsDir: dir, notify: { url } }));
  const run = async (over: object = {}) => {
    const lines: string[] = [];
    const code = await watch({ home: dir, out: (l) => lines.push(l), thresholds: { minDiskGb: 0 }, ...over });
    return { code, lines };
  };
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    drop();
  };
  return { dir, got, run, stop };
}

test("the command announces a runner that is down once, and a dry run announces nothing", async () => {
  const t = await setup();
  try {
    const dry = await t.run({ dryRun: true });
    assert.equal(dry.code, 1);
    assert.equal(t.got.length, 0);
    assert.equal(existsSync(join(t.dir, "watch-state.json")), false);
    assert.equal((await t.run()).code, 1);
    assert.equal((await t.run()).code, 1);
    assert.equal(t.got.length, 1);
    assert.equal(t.got[0].event, "watch");
    assert.equal(t.got[0].problems[0].kind, "unreachable");
    assert.ok(JSON.parse(readFileSync(join(t.dir, "watch-state.json"), "utf8")).alerted.unreachable);
    assert.equal(JSON.parse((await t.run({ json: true })).lines[0]!).ok, false);
  } finally {
    await t.stop();
  }
});

test("a failure is not lost while the webhook is down, from the first check on", async () => {
  let status = 500;
  const t = await setup(() => status);
  const save = (...jobs: WatchJob[]) => writeFileSync(join(t.dir, "state", "jobs.json"), JSON.stringify(jobs));
  try {
    save(job());
    await t.run();
    save(job(), job({ id: "jccccccccccc", state: "failed", updatedAt: ago(0) }));
    await t.run();
    status = 200;
    await t.run();
    assert.deepEqual(t.got.at(-1).problems.map((p: { kind: string }) => p.kind), ["unreachable", "failed"]);
    await t.run();
    assert.equal(t.got.length, 3);
  } finally {
    await t.stop();
  }
});

test("a damaged state file counts as none", async () => {
  const t = await setup();
  try {
    writeFileSync(join(t.dir, "watch-state.json"), '{"alerted":{},"seenUntil":7}');
    assert.equal((await t.run()).code, 1);
    assert.equal(t.got.length, 1);
  } finally {
    await t.stop();
  }
});

test("an alert that does not arrive is sent again", async () => {
  let status = 500;
  const t = await setup(() => status);
  try {
    assert.match((await t.run()).lines.join("\n"), /not delivered/);
    status = 200;
    await t.run();
    await t.run();
    assert.equal(t.got.length, 2);
  } finally {
    await t.stop();
  }
});
