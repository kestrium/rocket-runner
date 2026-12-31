import type { Config } from "../config.ts";
import { claudeAgent } from "./claude.ts";
import { codexAgent } from "./codex.ts";
import { commandAgent } from "./command.ts";
import type { Agent } from "./types.ts";

// The basics a command line program needs. Everything else in the runner's environment, such as a cloud token in the
// shell that started it, stays out of jobs unless the agent's `secrets` list names it.
const BASICS = new Set(
  [
    "PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
    "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "USER", "USERNAME", "USERDOMAIN", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TERM",
    "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "SSH_AUTH_SOCK", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
    "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_GIT_BASH_PATH", "CODEX_HOME", "NVM_DIR", "VOLTA_HOME", "PNPM_HOME", "BUN_INSTALL", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "JAVA_HOME", "ANDROID_HOME",
  ],
);

export function jobEnv(names: string[], secrets: Record<string, string>, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(from)) if (BASICS.has(k.toUpperCase()) || /^(LC_|XDG_)/.test(k)) out[k] = v;
  for (const n of names) {
    const v = secrets[n] ?? from[n];
    if (v !== undefined) out[n] = v;
  }
  return out;
}

export function createAgents(cfg: Config, secrets: Record<string, string>, hook: (url?: string) => string, dir: string, proofEnv: () => Record<string, string>): Map<string, { agent: Agent; env: NodeJS.ProcessEnv }> {
  const out = new Map<string, { agent: Agent; env: NodeJS.ProcessEnv }>();
  for (const [name, c] of Object.entries(cfg.agents)) {
    const env = jobEnv(c.secrets, secrets);
    const deps = { hook, dir, env, hidden: ["control.json", "secrets.env", "owner.json", "connector/**", "state/**"].map((f) => `${cfg.home}/${f}`) };
    const agent = c.type === "claude" ? claudeAgent(name, c, deps) : c.type === "codex" ? codexAgent(name, c, deps, () => ({ ...env, ...proofEnv() })) : commandAgent(name, c, deps);
    out.set(name, { agent, env });
  }
  return out;
}
