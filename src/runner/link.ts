// How the runner reaches its connector: directly when both live in one process, over HTTPS when the connector runs
// elsewhere. The runner always calls out, so this computer needs no open port either way.
import { CONTRACT, POLL_MAX_S } from "../contract.ts";
import type { RunnerPush, RunnerRequest } from "../contract.ts";
import type { Hub } from "../connector/hub.ts";
import { oneLine } from "../util.ts";

export interface Link {
  poll(signal: AbortSignal): Promise<RunnerRequest[]>;
  push(p: RunnerPush): Promise<void>;
}

export function localLink(hub: Hub, name: string): Link {
  return { poll: (signal) => hub.poll(name, POLL_MAX_S, signal), push: (p) => hub.push(name, p) };
}

export function remoteLink(origin: string, token: string): Link {
  const call = async (path: string, init: RequestInit) => {
    const r = await fetch(origin + path, { ...init, redirect: "error", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-rocket-contract": CONTRACT } });
    if (!r.ok) throw new Error(r.status === 401 ? "the relay does not accept RELAY_TOKEN" : `the relay answered ${r.status}: ${oneLine(await r.text(), 200)}`);
    return r.json();
  };
  return {
    async poll(signal) {
      return (await call(`/runner/poll?wait=${POLL_MAX_S}`, { signal: AbortSignal.any([signal, AbortSignal.timeout((POLL_MAX_S + 15) * 1000)]) })) as RunnerRequest[];
    },
    async push(p) {
      await call("/runner/push", { method: "POST", body: JSON.stringify(p), signal: AbortSignal.timeout(30_000) });
    },
  };
}
