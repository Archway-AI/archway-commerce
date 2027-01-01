import type { Config } from "./config.ts";

export type MalformedBodyReason = "empty" | "invalid_json";
export type EngineAnswer = {
  status: number;
  body: unknown;
  governanceRequest: string | null;
  malformedBody?: MalformedBodyReason;
};
export type EngineCall = { method: string; path: string; query?: Record<string, string>; body?: unknown; idempotencyKey?: string; headers?: Record<string, string> };

export class EngineUnreachable extends Error {
  readonly status?: number;
  readonly governanceRequest?: string | null;
  constructor(message: string, opts?: { status?: number; governanceRequest?: string | null; cause?: unknown }) {
    super(message, opts?.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "EngineUnreachable";
    this.status = opts?.status;
    this.governanceRequest = opts?.governanceRequest;
  }
}

export class ResponseAmbiguous extends EngineUnreachable {
  constructor(message: string, opts?: { status?: number; governanceRequest?: string | null; cause?: unknown }) {
    super(message, opts);
    this.name = "ResponseAmbiguous";
  }
}

const RETRY_SAME_KEY = "The write may or may not have arrived: retry with the same idempotencyKey so the engine answers with the first result instead of acting twice.";

export type Engine = {
  readonly orgPath: string;
  call(c: EngineCall): Promise<EngineAnswer>;
  previewShopifyProfile?(): Promise<EngineAnswer>;
  link(path: string): string;
};

export function engineClient(config: Config, fetchImpl: typeof fetch = fetch): Engine {
  const orgPath = `/admin/v1/orgs/${config.orgId}`;
  const secrets: [string, string][] = [[config.agentKey, "[agent key]"]];
  if (config.shopify && "accessToken" in config.shopify) secrets.push([config.shopify.accessToken, "[shopify token]"]);
  if (config.shopify && "clientSecret" in config.shopify) secrets.push([config.shopify.clientSecret, "[shopify secret]"]);
  const scrub = (text: string) => secrets.reduce((out, [secret, label]) => (secret ? out.split(secret).join(label) : out), text);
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
        throw new EngineUnreachable(scrub(idempotencyKey === undefined ? message : `${message}. ${RETRY_SAME_KEY}`), { cause: error });
      }
      const governanceRequest = res.headers.get("x-governance-request");
      let text: string;
      try {
        text = await res.text();
      } catch (error) {
        const message = `the engine at ${config.apiUrl} interrupted the response body after HTTP ${res.status}: ${(error as Error).message}`;
        throw new ResponseAmbiguous(scrub(idempotencyKey === undefined ? message : `${message}. ${RETRY_SAME_KEY}`), {
          status: res.status,
          governanceRequest,
          cause: error,
        });
      }
      if (!text.trim()) {
        return { status: res.status, body: null, governanceRequest, malformedBody: "empty" };
      }
      try {
        return { status: res.status, body: JSON.parse(text), governanceRequest };
      } catch {
        return { status: res.status, body: text, governanceRequest, malformedBody: "invalid_json" };
      }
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
