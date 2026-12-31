import assert from "node:assert/strict";
import { test } from "node:test";
import { checkGateRepos, parseConfig } from "../src/runner/config.ts";

const bad = (raw: unknown, want: RegExp) => assert.throws(() => parseConfig(raw, "/h"), want);

test("an empty file gives safe defaults", () => {
  const c = parseConfig({}, "/h");
  assert.deepEqual(Object.keys(c.agents), ["claude"]);
  assert.equal(c.worktrees, "always");
  assert.equal(c.gates.builtIn["push-main"], "*");
  assert.equal(c.gates.builtIn.deploy, "*");
  assert.deepEqual(c.gates.protectedBranches, ["main", "master", "production"]);
});

test("a mistake stops the start and names the setting", () => {
  bad({ slot: 2 }, /unknown setting slot/);
  bad({ slots: "2" }, /slots must be a number/);
  bad({ gates: { deplyo: false } }, /unknown setting gates\.deplyo/);
  bad({ gates: { deploy: "app" } }, /gates\.deploy must be/);
  bad({ gates: { custom: [{ name: "x", pattern: "(" }] } }, /gates\.custom\[0\]/);
  bad({ gates: { custom: [{ name: "deploy", pattern: "x" }] } }, /new gate name/);
  bad({ publicUrl: "http://rocket.example.com" }, /https/);
  bad({ projectsDir: "projects" }, /full path/);
  bad({ agents: { claude: { models: ["opus"], defaultModel: "sonnet" } } }, /defaultModel/);
  bad({ notify: { url: "https://example.com", on: ["aproval"] } }, /notify\.on/);
});

test("a gate for a repo that does not exist stops the start", () => {
  const { gates } = parseConfig({ gates: { deploy: ["shop"], custom: [{ name: "x", pattern: "x", repos: ["shpo"] }] } }, "/h");
  assert.throws(() => checkGateRepos(gates, ["shop"]), /custom x names shpo/);
  checkGateRepos(gates, ["shop", "shpo"]);
});

test("an agent that cannot be guarded has to be accepted by name", () => {
  bad({ agents: { aider: { command: ["aider"] } } }, /allowUnguarded/);
  assert.equal(parseConfig({ agents: { aider: { command: ["aider"], allowUnguarded: true } } }, "/h").agents.aider!.type, "command");
});
