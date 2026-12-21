// node conformance/acp/run.ts   against a running server: ACP_URL (default http://127.0.0.1:4738), STOREFRONT_TOKEN (default prototype-not-a-secret).
import { runAcpFixtures } from "./lib.ts";

const base = (process.env.ACP_URL ?? "http://127.0.0.1:4738").replace(/\/+$/, "");
const token = process.env.STOREFRONT_TOKEN ?? "prototype-not-a-secret";

const { ran, failures } = await runAcpFixtures(async (method, path, opts) => {
  const res = await fetch(`${base}${path}`, { method, headers: opts.headers, body: opts.body });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* CSV/JSONL */ }
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  return { status: res.status, headers, text, json };
}, { token });

for (const f of failures) console.log(`FAIL  ${f.fixture} [step ${f.step + 1}]  ${f.problem}`);
console.log(`${ran - failures.length}/${ran} steps pass${failures.length ? `, ${failures.length} fail` : ""}`);
process.exit(failures.length ? 1 : 0);
