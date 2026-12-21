// node conformance/ucp/run.ts   against a running server: UCP_URL (default http://127.0.0.1:4714), UCP_QUERY (a word that finds a product with two variants; default hoodie).
// STOREFRONT_TOKEN, when set, names the shop on every MCP call (X-Shopify-Storefront-Access-Token, which /api/ucp/mcp accepts); unset, the server
// serves its deployment's shop. A fixture's own headers still win.
import { runFixtures } from "./lib.ts";

const base = process.env.UCP_URL ?? "http://127.0.0.1:4714";
const shopHeader: Record<string, string> = process.env.STOREFRONT_TOKEN ? { "X-Shopify-Storefront-Access-Token": process.env.STOREFRONT_TOKEN } : {};
const answer = async (res: Response) => ({ status: res.status, json: res.status === 202 || res.status === 405 && !(res.headers.get("content-type") ?? "").includes("json") ? null : await res.json(), header: (n: string) => res.headers.get(n) });
const { ran, failures } = await runFixtures(
  async (body, headers = {}) => answer(await fetch(`${base}/api/ucp/mcp`, { method: "POST", headers: { "content-type": "application/json", ...shopHeader, ...headers }, body: JSON.stringify(body) })),
  { query: process.env.UCP_QUERY ?? "hoodie",
    http: async ({ method, path, body, headers = {} }) => answer(await fetch(`${base}${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })) });
for (const f of failures) console.log(`FAIL  ${f.fixture} [step ${f.step + 1}]  ${f.problem}`);
console.log(`${ran - failures.length}/${ran} steps pass${failures.length ? `, ${failures.length} fail` : ""}`);
process.exit(failures.length ? 1 : 0);
