// How the importer reaches Archway's admin API, in process for jobs and tests or over HTTP for the CLI.
export type ApiResponse = { status: number; json: any };
export type Api = {
  call(method: string, path: string, body?: unknown): Promise<ApiResponse>;
  /** Sends a raw string payload with an explicit Content-Type (e.g. `application/x-ndjson` for bulk imports). */
  callRaw?(method: string, path: string, body: string, contentType: string): Promise<ApiResponse>;
};

type Fetcher = (url: string, init: RequestInit) => Response | Promise<Response>;

function parseResponseText(text: string): unknown {
  try { return text ? JSON.parse(text) : null; } catch { return { error: text.slice(0, 200) }; }
}

export function httpApi(baseUrl: string, orgId: string, token: string, fetcher: Fetcher = fetch): Api {
  const root = `${baseUrl.replace(/\/+$/, "")}/admin/v1/orgs/${orgId}`;
  return {
    async call(method, path, body) {
      const res = await fetcher(`${root}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: parseResponseText(await res.text()) };
    },
    async callRaw(method, path, body, contentType) {
      const res = await fetcher(`${root}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": contentType }, body });
      return { status: res.status, json: parseResponseText(await res.text()) };
    },
  };
}

/** An Api over a Hono app (the tests' and the in-process runner's). */
export const appApi = (app: { request: (url: string, init: RequestInit) => Response | Promise<Response> }, orgId: string, token: string): Api =>
  httpApi("http://archway.invalid", orgId, token, (url, init) => app.request(new URL(url).pathname + new URL(url).search, init));
