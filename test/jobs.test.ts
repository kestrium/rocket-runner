import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Operation } from "../src/contract.ts";
import { Control } from "../src/runner/control.ts";
import { killLeftover } from "../src/runner/exec.ts";
import { HOOK } from "../src/node/app.ts";
import { Runner } from "../src/runner/runner.ts";
import type { JobManager } from "../src/runner/manager.ts";
import type { Job } from "../src/runner/store.ts";
import { FAKE_CLAUDE, eventually, git, workspace } from "./helpers.ts";

const drops: (() => unknown)[] = [];
after(async () => {
  for (const d of drops.reverse()) await d();
});

/** A runner without a connector, asked directly. */
async function setup(extra: object = {}) {
  const w = workspace(extra);
  const log = join(w.root, "calls.jsonl");
  let control!: Control;
  const make = () => new Runner({ cfg: w.cfg, secrets: { FAKE_LOG: log }, hook: HOOK, delegate: "rocket-runner delegate", hookUrl: () => control.hookUrl, log() {} });
  const runner = make();
  runner.store.load();
  control = new Control(w.cfg.home, runner.manager, async () => null);
  await control.listen();
  drops.push(w.drop, () => control.close(), () => runner.stop());
  let n = 0;
  const start = (prompt: string, o: Partial<Extract<Operation, { op: "job.start" }>> = {}) =>
    runner.manager.start({ jobId: `jtest0000${n++}`, title: "t", repo: "app", prompt, by: "grok", ...o }).id;
  const m = runner.manager;
  const until = (id: string, state: Job["state"]) => eventually(() => m.job(id).state === state && !m.running.has(id) && m.view(m.job(id)));
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; input: string; cwd: string; env: string[] }) : []);
  return { ...w, runner, make, m, start, until, calls, control };
}

test("a job works on its own branch, and a message continues its session", async () => {
  const t = await setup();
  const id = t.start("WRITE=made.txt");
  const done = await t.until(id, "done");
  assert.equal(done.result, "done");
  assert.equal(done.costUsd, 0.25);
  assert.equal(done.branch, `rocket/${id}`);
  assert.ok(existsSync(join(`${t.cfg.home}-worktrees`, id, "made.txt")));
  assert.ok(!existsSync(join(t.repo, "made.txt")), "the owner's own checkout is left alone");
  const diff = await t.m.diff(id);
  assert.match(diff.files, /made\.txt \(new/);
  t.m.message(id, "again", "queue", "grok");
  await eventually(() => t.m.job(id).turns === 2 && t.m.job(id).state === "done");
  const [first, second] = t.calls();
  assert.equal(second!.argv[second!.argv.indexOf("--resume") + 1], t.m.job(id).session);
  assert.match(first!.input, /You are Rocket job/);
  assert.equal(second!.input, "again");
});

test("the same request twice is one job, and a bad one is refused", async () => {
  const t = await setup();
  const id = t.start("x");
  assert.equal(t.m.start({ jobId: id, title: "t", repo: "app", prompt: "x", by: "grok" }).id, id);
  assert.equal(t.m.views().length, 1);
  assert.throws(() => t.start("x", { repo: "nope" }), /no repo named/);
  assert.throws(() => t.start("x", { repo: "../app" }), /no repo named/);
  assert.throws(() => t.start("x", { model: "gpt" }), /has no model/);
  assert.throws(() => t.start("x", { agent: "nope" }), /no agent named/);
  await t.until(id, "done");
});

test("only the basics of the environment reach an agent", async () => {
  process.env.CLOUD_TOKEN = "x";
  const t = await setup();
  await t.until(t.start("x"), "done");
  const { env } = t.calls()[0]!;
  assert.ok(env.includes("PATH") || env.includes("Path"));
  assert.ok(env.includes("FAKE_LOG"));
  assert.ok(!env.includes("CLOUD_TOKEN"));
});

test("a held command runs only after the owner approves that very command", async () => {
  const t = await setup();
  const id = t.start("RUN=git push origin main");
  const held = await t.until(id, "needs_approval");
  assert.match(held.result!, /code 2: Blocked: push-main:app needs the owner's approval/);
  assert.deepEqual(held.holds.map((h) => [h.action, h.detail]), [["push-main:app", "git push origin main"]]);
  assert.throws(() => t.m.decide(id, "h0000000000000000", true, "owner"), /no such held action/);
  t.m.decide(id, held.holds[0]!.id, true, "owner");
  assert.equal((await t.until(id, "done")).result, "ran git push origin main");
  t.m.message(id, "RUN=git push origin main", "queue", "grok");
  const twice = await t.until(id, "needs_approval"); // an approval is used up by the turn that used it
  t.m.decide(id, twice.holds[0]!.id, false, "owner");
  await t.until(id, "done");
  // Another command of the same kind was never shown, so it is held in its turn.
  t.m.message(id, "RUN=git push --force origin main", "queue", "grok");
  const again = await t.until(id, "needs_approval");
  assert.equal(again.holds[0]!.detail, "git push --force origin main");
  t.m.decide(id, again.holds[0]!.id, false, "owner");
  await t.until(id, "done");
  t.m.message(id, "RUN=git push --force origin main", "queue", "grok");
  assert.match((await eventually(() => t.m.job(id).turns === 7 && t.m.job(id).state === "done" && t.m.view(t.m.job(id)))).result!, /said no/);
});

test("an approval given in advance covers its action and runs out", async () => {
  const t = await setup();
  const id = t.start("RUN=git push origin main", { approvals: ["push-main:app"] });
  assert.equal((await t.until(id, "done")).result, "ran git push origin main");
  t.m.job(id).grants[0]!.until = 0;
  t.m.message(id, "RUN=git push origin main", "queue", "grok");
  await t.until(id, "needs_approval");
});

test("the hook of a job that ended, or of nobody, is refused", async () => {
  const t = await setup();
  const ask = async (token: string, body: unknown) =>
    (await (await fetch(t.control.hookUrl, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).json()) as { allow?: boolean };
  const call = { tool_name: "Bash", tool_input: { command: "ls" }, cwd: t.repo };
  assert.notEqual((await ask("wrong", call)).allow, true);
  const id = t.start("SLEEP=1500");
  const { token } = await eventually(() => t.m.running.get(id)?.handle && t.m.running.get(id));
  assert.equal((await ask(token, call)).allow, true);
  assert.notEqual((await ask(token, { ...call, cwd: undefined })).allow, true);
  await t.until(id, "done");
  assert.notEqual((await ask(token, call)).allow, true);
});

test("jobs wait for a slot in the order they came, and pausing holds them back", async () => {
  const t = await setup({ slots: 1 });
  const [a, b] = [t.start("SLEEP=300"), t.start("x")];
  assert.equal(t.m.job(b).state, "queued");
  t.m.paused = true;
  await t.until(a, "done");
  assert.equal(t.m.job(b).state, "queued");
  t.m.paused = false;
  t.m.pump();
  await t.until(b, "done");
});

test("interrupting puts the message in at once, and cancelling ends the job", async () => {
  const t = await setup();
  const id = t.start("SLEEP=20000");
  await eventually(() => t.m.job(id).delivered);
  t.m.message(id, "first", "interrupt", "grok");
  t.m.message(id, "do this instead", "interrupt", "grok");
  await t.until(id, "done");
  assert.equal(t.calls().at(-1)!.input, "first\n\ndo this instead");
  t.m.message(id, "SLEEP=20000", "queue", "grok");
  await eventually(() => t.m.running.get(id)?.handle);
  t.m.cancel(id, "grok");
  await eventually(() => !t.m.running.has(id));
  assert.equal(t.m.job(id).state, "cancelled");
  assert.throws(() => t.m.message(id, "x", "queue", "grok"), /cancelled/);
});

test("a usage limit parks the job until it resets; another failure ends it", async () => {
  const t = await setup();
  const id = t.start("LIMIT");
  const parked = await t.until(id, "waiting");
  const wait = Date.parse(parked.resumeAt!) - Date.now();
  assert.ok(wait > 55 * 60_000 && wait < 65 * 60_000);
  t.m.job(id).resumeAt = new Date(0).toISOString();
  t.m.tick();
  await t.until(id, "done");
  const bad = await t.until(t.start("FAIL"), "failed");
  assert.equal(bad.error, "it broke");
});

test("after a crash the jobs go on by themselves", async () => {
  const t = await setup();
  const id = t.start("SLEEP=20000");
  await eventually(() => t.m.job(id).delivered);
  await t.runner.stop();
  assert.match(readFileSync(join(t.cfg.home, "state", "jobs.json"), "utf8"), /"state":"running"/);
  const next = t.make();
  drops.push(() => next.stop());
  (t.control as unknown as { manager: JobManager }).manager = next.manager;
  next.store.load();
  await next.manager.recover();
  await eventually(() => next.manager.job(id).state === "done");
  assert.match(t.calls().at(-1)!.input, /Rocket restarted/);
  assert.ok(t.calls().at(-1)!.argv.includes("--resume"));
});

test("a text the agent never got to read is given to it again", async () => {
  const t = await setup();
  const id = t.start("MUTE SLEEP=3000 the task");
  await eventually(() => t.m.job(id).session);
  t.m.message(id, "and this", "interrupt", "grok");
  await t.until(id, "done");
  const { input, argv } = t.calls().at(-1)!;
  assert.match(input, /You are Rocket job[^]+the task\n\nand this$/);
  assert.ok(!argv.includes("--resume"));
  assert.equal(t.m.job(id).turns, 1);
});

test("stopping while a worktree is being made starts no agent, and the half made folder is made again", async () => {
  const t = await setup();
  const id = t.start("x");
  await t.runner.stop();
  assert.deepEqual(t.calls(), []);
  const next = t.make();
  drops.push(() => next.stop());
  next.store.load();
  const j = next.store.jobs.get(id)!;
  delete j.worktree; // as if the stop had come in the middle of the checkout
  const path = join(`${t.cfg.home}-worktrees`, id);
  rmSync(join(path, "readme.md"), { force: true });
  await next.manager.recover();
  await eventually(() => next.manager.job(id).state === "done");
  assert.ok(existsSync(join(path, "readme.md")));
});

test("an agent left behind by a crash is ended, and a stranger with its number is not", async () => {
  const t = await setup();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", detached: process.platform !== "win32" });
  drops.push(() => child.kill());
  const gone = new Promise((r) => child.on("exit", r));
  assert.equal(await killLeftover({ pid: child.pid!, at: Date.now() - 3600_000 }), false);
  assert.equal(child.exitCode, null);
  assert.equal(await killLeftover({ pid: child.pid!, at: Date.now() }), true);
  await gone;
  await t.runner.stop();
});

test("every held action on a line needs its own yes, and one no ends them all", async () => {
  const t = await setup();
  const line = "RUN=git push origin main && npm publish";
  const id = t.start(line);
  const held = await t.until(id, "needs_approval");
  assert.deepEqual(held.holds.map((h) => h.action), ["push-main:app", "publish:app"]);
  assert.match(held.holds[1]!.detail, /as part of:\ngit push origin main && npm publish/);
  t.m.decide(id, held.holds[0]!.id, true, "owner");
  assert.equal(t.m.job(id).state, "needs_approval", "half a yes does not start it");
  t.m.decide(id, held.holds[1]!.id, true, "owner");
  t.m.message(id, line, "queue", "owner");
  assert.equal((await t.until(id, "done")).result, "ran git push origin main && npm publish");
  t.m.message(id, line, "queue", "owner");
  const again = await t.until(id, "needs_approval");
  t.m.decide(id, again.holds[1]!.id, false, "owner");
  assert.equal(t.m.job(id).held.length, 0);
  assert.ok(!t.m.job(id).grants.length);
});

test("an approval is for the files as they were when the job was told", async () => {
  const t = await setup();
  const id = t.start("RUN=git push origin main");
  const held = await t.until(id, "needs_approval");
  t.m.decide(id, held.holds[0]!.id, true, "owner");
  t.m.message(id, "WRITE=extra.txt RUN=git push origin main", "queue", "grok");
  const again = await t.until(id, "needs_approval");
  assert.equal(again.holds.length, 1);
  assert.equal(again.turns, 2);
});

test("someone who may not approve cannot spend an approval given in advance", async () => {
  const t = await setup();
  const id = t.start("x", { approvals: ["push-main:app"] });
  await t.until(id, "done");
  t.m.message(id, "RUN=git push origin main", "queue", "other", false);
  assert.equal((await t.until(id, "needs_approval")).holds.length, 1);
});

test("the owner's worktree rule cannot be waved away", async () => {
  const always = await setup();
  const a = always.start("x", { worktree: false });
  assert.equal((await always.until(a, "done")).branch, `rocket/${a}`);
  const free = await setup({ worktrees: "when-busy" });
  const b = free.start("x", { worktree: true });
  assert.equal((await free.until(b, "done")).branch, `rocket/${b}`);
});

test("a silent job is restarted once, then given up on", async () => {
  const t = await setup();
  const id = t.start("SLEEP=20000");
  await eventually(() => t.m.job(id).delivered);
  t.m.running.get(id)!.lastOutput = 0;
  t.m.tick();
  await t.until(id, "done");
  assert.match(t.calls().at(-1)!.input, /no sign of life/);
});

test("work handed to another agent comes back as a message", async () => {
  const t = await setup({ agents: { claude: { command: FAKE_CLAUDE, secrets: ["FAKE_LOG"] }, plain: { command: [process.execPath], allowUnguarded: true } } });
  const parent = t.start("SLEEP=2500");
  const { token } = await eventually(() => t.m.running.get(parent)?.handle && t.m.running.get(parent));
  await assert.rejects(t.m.delegate(token, { agent: "plain", title: "x", prompt: "x" }), /no guard/);
  const child = await t.m.delegate(token, { agent: "claude", title: "part", prompt: "WRITE=part.txt SLEEP=1000" });
  const childRun = await eventually(() => t.m.running.get(child)?.handle && t.m.running.get(child));
  await assert.rejects(t.m.delegate(childRun.token, { agent: "claude", title: "deeper", prompt: "x" }), /cannot hand out/);
  await assert.rejects(t.m.delegate("nobody", { agent: "claude", title: "x", prompt: "x" }), /only a running job/);
  await eventually(() => t.m.job(parent).turns === 2 && t.m.job(parent).state === "done");
  assert.match(t.calls().at(-1)!.input, /"part" \(claude, branch rocket\/j[^)]+\) ended: done/);
});

test("cleaning keeps unsaved work, never follows a link, and a removed worktree comes back", async () => {
  const t = await setup();
  writeFileSync(join(t.repo, ".gitignore"), "node_modules\n");
  git(t.repo, "add", ".");
  git(t.repo, "commit", "-qm", "ignore");
  mkdirSync(join(t.repo, "node_modules"));
  writeFileSync(join(t.repo, "node_modules", "keep.js"), "");
  const [dirty, clean] = [t.start("WRITE=made.txt"), t.start("x")];
  await Promise.all([t.until(dirty, "done"), t.until(clean, "done")]);
  symlinkSync(join(t.repo, "node_modules"), join(`${t.cfg.home}-worktrees`, clean, "node_modules"), "junction");
  const lines = await t.m.clean(-1);
  assert.match(lines.join("\n"), /kept .*uncommitted/);
  assert.ok(!existsSync(join(`${t.cfg.home}-worktrees`, clean)));
  assert.ok(existsSync(join(t.repo, "node_modules", "keep.js")), "the shared install survives");
  assert.match(git(t.repo, "branch", "--list", "rocket/*"), new RegExp(clean));
  t.m.message(clean, "go on", "queue", "grok");
  await t.until(clean, "done");
  assert.ok(existsSync(join(`${t.cfg.home}-worktrees`, clean, "readme.md")));
});

test("a damaged job file is set aside, not lost", async () => {
  const t = await setup();
  const file = join(t.cfg.home, "state", "jobs.json");
  writeFileSync(file, "{oops");
  t.runner.store.load();
  assert.ok(!existsSync(file));
  rmSync(file, { force: true });
});
