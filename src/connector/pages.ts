// The few HTML pages the owner sees. Server-rendered, no scripts, every value escaped.
import type { JobView } from "../contract.ts";
import { ALL_SCOPES, DEFAULT_SCOPES, SCOPES } from "./access.ts";
import type { Credential } from "./access.ts";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
const e = escapeHtml;

const STYLE = `
:root{color-scheme:light dark;--bg:#f7f7f5;--card:#fff;--ink:#16181d;--dim:#5d6470;--line:#dcdee3;--accent:#c2410c;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#101216;--card:#191c22;--ink:#eceef2;--dim:#9aa2b1;--line:#2c313b;--accent:#fb923c;--on:#16181d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:40rem;margin:0 auto;padding:2rem 1rem 4rem}h1{font-size:1.5rem;line-height:1.25;margin:0 0 .5rem}h2{font-size:1.1rem;margin:2rem 0 .5rem}
p{margin:.5rem 0}.dim{color:var(--dim)}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:1rem;margin:.75rem 0}
code,pre{font:.875rem/1.45 ui-monospace,Consolas,monospace;overflow-wrap:anywhere;white-space:pre-wrap}pre{background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:.6rem;margin:.6rem 0}
label{display:block;margin:.4rem 0}label.row{display:flex;gap:.6rem;align-items:flex-start}label.row input{margin-top:.35rem}
input[type=password],input[type=text]{width:100%;font:inherit;padding:.6rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:inherit}
.actions{display:flex;gap:.6rem;margin-top:.9rem;flex-wrap:wrap}button{font:inherit;min-height:44px;padding:.5rem 1.1rem;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}
button.go{background:var(--accent);border-color:var(--accent);color:var(--on);font-weight:600}.warn{border-left:4px solid var(--accent)}form.inline{display:inline}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

export function html(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      // same-origin, not no-referrer: a form posted under no-referrer carries `Origin: null` and would be refused.
      "referrer-policy": "same-origin",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      ...headers,
    },
  });
}

const KEY_FIELD = `<label>Owner key<input type="password" name="owner_key" autocomplete="current-password" required autofocus></label>`;

function scopeBoxes(): string {
  return ALL_SCOPES
    .map((s) => `<label class="row"><input type="checkbox" name="allow_scope" value="${s}"${DEFAULT_SCOPES.includes(s) ? " checked" : ""}><span>${e(SCOPES[s])}</span></label>`)
    .join("");
}

export function consentPage(o: { app: string; sendsTo: string; local: boolean; params: Record<string, string>; error?: string }): string {
  const hidden = Object.entries(o.params).map(([k, v]) => `<input type="hidden" name="${e(k)}" value="${e(v)}">`).join("");
  return page(
    "Connect an app",
    `<h1>Let ${e(o.app)} use this computer?</h1>
<p class="dim">The app named itself; that name is not verified. Access goes to <strong>${e(o.sendsTo)}</strong>.</p>
${o.local ? `<div class="card warn">That address is an app on the device you are using now. Continue only if you just started connecting from it.</div>` : ""}
${o.error ? `<div class="card warn" role="alert">${e(o.error)}</div>` : ""}
<form method="post" action="/authorize">${hidden}<div class="card">${scopeBoxes()}
<p class="dim">Leave approving off and an agent can ask for a deploy but only you can allow it, on the console page.</p></div>
${KEY_FIELD}<div class="actions"><button class="go" name="decision" value="allow">Connect</button><button name="decision" value="deny" formnovalidate>Cancel</button></div></form>`,
  );
}

export function signInPage(error?: string): string {
  return page(
    "Rocket console",
    `<h1>Rocket console</h1><p class="dim">Approve held actions and manage what is connected.</p>
${error ? `<div class="card warn" role="alert">${e(error)}</div>` : ""}
<form method="post" action="/console/sign-in">${KEY_FIELD}<div class="actions"><button class="go">Sign in</button></div></form>`,
  );
}

const button = (action: string, fields: Record<string, string>, label: string, go = false) =>
  `<form class="inline" method="post" action="${action}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${e(v)}">`).join("")}<button${go ? ` class="go"` : ""}>${label}</button></form>`;

export function consolePage(o: { jobs: JobView[]; nodes: { name: string; online: boolean }[]; credentials: Credential[]; notice?: string; secret?: { name: string; value: string } }): string {
  const holds = o.jobs.flatMap((j) => j.holds.map((h) => ({ j, h })));
  const running = o.jobs.filter((j) => j.state === "running" || j.state === "queued" || j.state === "waiting");
  return page(
    "Rocket console",
    `<h1>Rocket console</h1>
<p class="dim">${o.nodes.length ? o.nodes.map((n) => `${e(n.name)}: ${n.online ? "online" : "offline"}`).join(", ") : "No computer has connected yet."}</p>
${o.notice ? `<div class="card" role="status">${e(o.notice)}</div>` : ""}
${o.secret ? `<div class="card warn"><p>Token for <strong>${e(o.secret.name)}</strong>. It is shown once.</p><pre>${e(o.secret.value)}</pre></div>` : ""}
<h2>Waiting for you</h2>
${holds.length ? holds.map(({ j, h }) => `<div class="card"><strong>${e(h.action)}</strong><p class="dim">${e(j.title)} (${e(j.repo)})</p><pre>${e(h.detail)}</pre>
<p class="dim">Approving lets this job run exactly this, once, on its files as they are now.${j.holds.length > 1 ? " A line with several held actions starts once all of them are approved." : ""}</p>
<div class="actions">${button("/console/decide", { job: j.id, hold: h.id, allow: "yes" }, "Approve", true)}${button("/console/decide", { job: j.id, hold: h.id, allow: "no" }, "Deny")}</div></div>`).join("") : `<p class="dim">Nothing is held.</p>`}
<h2>Active jobs</h2>
${running.length ? running.map((j) => `<div class="card"><strong>${e(j.title)}</strong><p class="dim">${e(j.repo)}, ${e(j.state)}, ${Math.round(j.activeMinutes)} min</p>${j.lastActivity ? `<p><code>${e(j.lastActivity)}</code></p>` : ""}</div>`).join("") : `<p class="dim">No job is running.</p>`}
<h2>Connected</h2>
${o.credentials.map((c) => `<div class="card"><strong>${e(c.name)}</strong> <span class="dim">${c.kind === "runner" ? "computer" : c.kind === "app" ? "signed-in app" : "token"}</span>
<p class="dim">${e(c.scopes.join(", ") || "runs jobs")}</p>${button("/console/revoke", { id: c.id }, "Revoke")}</div>`).join("") || `<p class="dim">Nothing is connected yet.</p>`}
<h2>Create a token</h2>
<form class="card" method="post" action="/console/token"><label>Name<input type="text" name="name" pattern="[a-z0-9][a-z0-9_\\-]{0,39}" required placeholder="grok-bot"></label>
<label class="row"><input type="radio" name="kind" value="client" checked><span>For an app that sends an Authorization header</span></label>
<label class="row"><input type="radio" name="kind" value="runner"><span>For a computer that runs jobs</span></label>
<p>What an app may do:</p>${scopeBoxes()}<div class="actions"><button class="go">Create</button></div></form>
<p>${button("/console/sign-out", {}, "Sign out")}</p>`,
  );
}

export function messagePage(title: string, text: string): string {
  return page(title, `<h1>${e(title)}</h1><p>${e(text)}</p>`);
}
