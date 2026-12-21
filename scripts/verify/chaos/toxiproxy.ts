// A Toxiproxy server (Shopify/toxiproxy, MIT) for one chaos scenario: started on a loopback ephemeral port, driven over its HTTP API with fetch
// (no npm client), stopped with the scenario. Every proxy listens on and forwards to a loopback address only (guard.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { freePort } from "../run.ts";
import { proxySpec } from "./guard.ts";

export type Toxic = {
  name: string;
  type: "latency" | "bandwidth" | "slow_close" | "timeout" | "reset_peer" | "slicer" | "limit_data";
  stream?: "upstream" | "downstream";
  toxicity?: number;
  attributes: Record<string, number>;
};

export class Toxiproxy {
  readonly api: string;
  private child: ChildProcess;
  private constructor(api: string, child: ChildProcess) {
    this.api = api;
    this.child = child;
  }

  /** Starts `bin` on 127.0.0.1:<free port> and waits for its API. Throws when it does not answer within `readyMs`. */
  static async start(bin: string, log: string, readyMs = 10_000): Promise<Toxiproxy> {
    const port = await freePort();
    const child = spawn(bin, ["-host", "127.0.0.1", "-port", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
    const out = createWriteStream(log);
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
    const proxy = new Toxiproxy(`http://127.0.0.1:${port}`, child);
    let failed: Error | undefined;
    child.on("error", (e) => { failed = e; });
    const deadline = Date.now() + readyMs;
    while (Date.now() < deadline) {
      if (failed || child.exitCode !== null) break;
      try { if ((await fetch(`${proxy.api}/version`, { signal: AbortSignal.timeout(1000) })).ok) return proxy; } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill("SIGKILL");
    throw new Error(`toxiproxy-server did not start: ${failed?.message ?? `no answer on ${proxy.api} after ${readyMs} ms`}`);
  }

  async version(): Promise<string> {
    return (await (await fetch(`${this.api}/version`)).text()).trim();
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(`${this.api}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`toxiproxy ${method} ${path}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  }

  /** A proxy from a free loopback port to `upstream` (loopback only). Returns the listen address. */
  async proxy(name: string, upstream: string): Promise<string> {
    const listen = `127.0.0.1:${await freePort()}`;
    await this.call("POST", "/proxies", proxySpec(name, listen, upstream));
    return listen;
  }

  addToxic(proxy: string, toxic: Toxic) {
    return this.call("POST", `/proxies/${proxy}/toxics`, { stream: "downstream", toxicity: 1, ...toxic });
  }

  removeToxic(proxy: string, name: string) {
    return this.call("DELETE", `/proxies/${proxy}/toxics/${name}`);
  }

  /** Disabled: the listener is closed and existing connections are cut (connection refused until enabled again). */
  setEnabled(proxy: string, enabled: boolean) {
    return this.call("POST", `/proxies/${proxy}`, { enabled });
  }

  /** Removes every toxic and enables every proxy. */
  reset() {
    return this.call("POST", "/reset");
  }

  async stop() {
    if (this.child.exitCode !== null) return;
    this.child.kill("SIGTERM");
    await new Promise<void>((resolve) => { const t = setTimeout(() => { this.child.kill("SIGKILL"); resolve(); }, 3000); this.child.once("exit", () => { clearTimeout(t); resolve(); }); });
  }
}
