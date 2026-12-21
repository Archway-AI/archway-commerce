// How the importer reaches Archway's admin API, in process for jobs and tests or over HTTP for the CLI.
export type ApiResponse = { status: number; json: any };
export type Api = { call(method: string, path: string, body?: unknown): Promise<ApiResponse> };

type Fetcher = (url: string, init: RequestInit) => Response | Promise<Response>;

export function httpApi(baseUrl: string, orgId: string, token: string, fetcher: Fetcher = fetch): Api {
  const root = `${baseUrl.replace(/\/+$/, "")}/admin/v1/orgs/${orgId}`;
  return {
    async call(method, path, body) {
      const res = await fetcher(`${root}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { error: text.slice(0, 200) }; }
      return { status: res.status, json };
    },
  };
}

/** An Api over a Hono app (the tests' and the in-process runner's). */
export const appApi = (app: { request: (url: string, init: RequestInit) => Response | Promise<Response> }, orgId: string, token: string): Api =>
  httpApi("http://archway.invalid", orgId, token, (url, init) => app.request(new URL(url).pathname + new URL(url).search, init));
