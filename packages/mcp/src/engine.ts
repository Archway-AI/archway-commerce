// The engine's admin API, as the agent key sees it. The only place that sends the key.
import type { Config } from "./config.ts";

export type EngineAnswer = { status: number; body: unknown; governanceRequest: string | null };
export type EngineCall = { method: string; path: string; query?: Record<string, string>; body?: unknown; idempotencyKey?: string; headers?: Record<string, string> };

export class EngineUnreachable extends Error {}

const RETRY_SAME_KEY = "The write may or may not have arrived: retry with the same idempotencyKey so the engine answers with the first result instead of acting twice.";

export type Engine = {
  readonly orgPath: string;
  call(c: EngineCall): Promise<EngineAnswer>;
  previewShopifyProfile?(): Promise<EngineAnswer>;
  /** A link to a path under the org, for people. */
  link(path: string): string;
};

export function engineClient(config: Config, fetchImpl: typeof fetch = fetch): Engine {
  const orgPath = `/admin/v1/orgs/${config.orgId}`;
  const scrub = (text: string) => text.split(config.agentKey).join("[agent key]");
  const engine: Engine = {
    orgPath,
    link: (path) => `${config.apiUrl}${orgPath}${path}`,
    async call({ method, path, query, body, idempotencyKey, headers: extra }) {
      const url = new URL(`${config.apiUrl}${orgPath}${path}`);
      for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
      const headers: Record<string, string> = { authorization: `Bearer ${config.agentKey}`, accept: "application/json" };
      Object.assign(headers, extra);
      if (body !== undefined) headers["content-type"] = "application/json";
      if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
      let res: Response;
      try {
        res = await fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(config.timeoutMs), redirect: "error" });
      } catch (error) {
        const message = `the engine at ${config.apiUrl} did not answer: ${(error as Error).message}`;
        throw new EngineUnreachable(scrub(idempotencyKey === undefined ? message : `${message}. ${RETRY_SAME_KEY}`));
      }
      const text = await res.text();
      let parsed: unknown = text;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON: keep the text */ }
      return { status: res.status, body: parsed, governanceRequest: res.headers.get("x-governance-request") };
    },
  };
  const connection = config.shopify;
  if (connection) {
    engine.previewShopifyProfile = () => engine.call({
      method: "POST", path: "/import-jobs/store-profile", body: { ...connection, summaryOnly: true },
    });
  }
  return engine;
}
