// Replays the Customer Account fixtures against a running server and compares the shape of each answer with the one written in the
// fixture. Usage: node conformance/customer-account/run.ts   (needs the development server of scripts/dev-customer-server.ts and the
// client of scripts/seed-customer-account.ts; CONFORMANCE_URL defaults to https://127.0.0.1:4691, and the certificate of a self-signed
// server goes in NODE_EXTRA_CA_CERTS).
//
// These fixtures are written by hand, in the shapes of Shopify's published Customer Account API schema (2026-10), because a recording
// needs a real shop and a real shopper. They hold the documents vercel/shop and Hydrogen's skeleton template send (the source of each is
// in its file). The run signs in the way Hydrogen does (authorization code with PKCE, a one-time code by email) and then replays the
// fixtures in file order, so one fixture can use what an earlier one made: `capture` saves a value, and "@name" in `variables` uses it.
// Values are not compared (they are examples); the field structure and the type of each value are. A fixture's `errors` must be absent.
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { firstShapeDiff, show } from "../lib/diff.ts";
import { API_VERSION } from "../../src/http/api-version.ts";

const base = (process.env.CONFORMANCE_URL ?? "https://127.0.0.1:4691").replace(/\/+$/, "");
const clientId = process.env.CA_CLIENT_ID ?? "shp_dev_archway_shop_local";
const clientSecret = process.env.CA_CLIENT_SECRET ?? "dev-only-client-secret-not-a-secret";
const redirectUri = process.env.CA_REDIRECT_URI ?? "https://127.0.0.1:3443/account/authorize";
const SHOP = "1";
const dir = new URL("./fixtures/", import.meta.url);

type Fixture = { source: string; note: string | null; kind: string; query: string | null; variables: Record<string, unknown>; response: unknown; capture: Record<string, string> };

const b64url = (b: Buffer) => b.toString("base64url");
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
const hidden = (page: string, name: string) => {
  const m = new RegExp(`name="${name}" value="([^"]*)"`).exec(page);
  if (!m) throw new Error(`no ${name} field in the sign-in page`);
  return m[1].replace(/&amp;/g, "&");
};

async function signIn(email: string): Promise<{ accessToken: string; claims: Record<string, unknown>; nonce: string }> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const nonce = b64url(randomBytes(12));
  const authorize = await fetch(`${base}/authentication/${SHOP}/oauth/authorize?${form({
    client_id: clientId, response_type: "code", redirect_uri: redirectUri, scope: "openid email customer-account-api:full", state: "s1", nonce, code_challenge: challenge, code_challenge_method: "S256",
  })}`);
  if (authorize.status !== 200) throw new Error(`authorize answered ${authorize.status}`);
  const codePage = await fetch(`${base}/authentication/${SHOP}/login/email`, { method: "POST", headers: FORM, body: form({ ctx: hidden(await authorize.text(), "ctx"), email }) });
  const codeHtml = await codePage.text();
  if (codePage.status !== 200) throw new Error(`login/email answered ${codePage.status}`);
  const mail = await (await fetch(`${base}/__e2e/mail?to=${encodeURIComponent(email)}`)).json() as { code?: string };
  if (!mail.code) throw new Error("the server captured no sign-in code");
  const back = await fetch(`${base}/authentication/${SHOP}/login/code`, { method: "POST", redirect: "manual", headers: FORM, body: form({ ctx: hidden(codeHtml, "ctx"), code: mail.code }) });
  if (back.status !== 302) throw new Error(`login/code answered ${back.status}`);
  const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
  const token = await fetch(`${base}/authentication/${SHOP}/oauth/token`, {
    method: "POST", headers: { ...FORM, authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}` },
    body: form({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier }),
  });
  if (token.status !== 200) throw new Error(`oauth/token answered ${token.status}`);
  const tokens = await token.json() as { access_token: string; id_token: string };
  const claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
  return { accessToken: tokens.access_token, claims, nonce };
}

const at = (value: unknown, path: string) => path.split(".").reduce<any>((v, key) => v?.[key], value);
const substitute = (value: unknown, saved: Map<string, string>): unknown => {
  if (typeof value === "string" && value.startsWith("@")) {
    const hit = saved.get(value.slice(1));
    if (hit === undefined) throw new Error(`nothing was captured as ${value}`);
    return hit;
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, saved));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, saved)]));
  return value;
};

/** Every key of `expected` is in `actual` with the same kind of value. Extra keys in `actual` are fine (a discovery document may say more). */
function subsetDiff(expected: unknown, actual: unknown, path = ""): { path: string; expected: unknown; actual: unknown } | null {
  const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  if (kind(expected) !== kind(actual)) return { path, expected: kind(expected), actual: kind(actual) };
  if (kind(expected) === "object") {
    for (const k of Object.keys(expected as object)) {
      const d = subsetDiff((expected as any)[k], (actual as any)?.[k], path ? `${path}.${k}` : k);
      if (d) return d;
    }
  }
  return null;
}

const email = `conformance-${Date.now()}@example.com`;
const placed = await fetch(`${base}/__e2e/orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, fulfil: true, refundMinor: 100 }) });
if (placed.status !== 200) throw new Error(`could not place the test order: ${placed.status} ${await placed.text()}`);
const { accessToken, claims, nonce } = await signIn(email);

let failed = 0;
const report = (name: string, outcome: string) => { console.log(`${name.padEnd(56)} ${outcome}`); if (!outcome.startsWith("PASS")) failed++; };

const discovery = await (await fetch(`${base}/authentication/${SHOP}/.well-known/openid-configuration`)).json() as { issuer: string };
report("id token claims (iss, aud, nonce, exp)", claims.iss === discovery.issuer && claims.aud === clientId && claims.nonce === nonce && Number(claims.exp) > Date.now() / 1000
  ? "PASS" : `FAIL  ${show(claims)}`);

const saved = new Map<string, string>();
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
for (const file of files) {
  const fixture = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as Fixture;
  try {
    if (fixture.kind.startsWith("http:")) {
      const res = await fetch(`${base}${fixture.kind.slice(5).replace("{shop}", SHOP)}`);
      const diff = subsetDiff(fixture.response, await res.json());
      report(file, diff ? `FAIL  ${diff.path}  expected ${show(diff.expected)}  actual ${show(diff.actual)}` : "PASS");
      continue;
    }
    const res = await fetch(`${base}/${SHOP}/account/customer/api/${API_VERSION}/graphql`, {
      method: "POST", headers: { "content-type": "application/json", authorization: accessToken },
      body: JSON.stringify({ query: fixture.query, variables: substitute(fixture.variables, saved) }),
    });
    const got = await res.json() as { data?: unknown; errors?: unknown };
    if (res.status !== 200 || got.errors) { report(file, `FAIL  status ${res.status}  errors ${show(got.errors)}`); continue; }
    for (const [name, path] of Object.entries(fixture.capture)) saved.set(name, at(got, path));
    const diff = firstShapeDiff(fixture.response, got);
    report(file, diff ? `FAIL  ${diff.path}  expected ${show(diff.expected)}  actual ${show(diff.actual)}` : "PASS");
  } catch (error) {
    report(file, `FAIL  ${(error as Error).message}`);
  }
}
console.log(`\n${files.length + 1 - failed} passed, ${failed} failed, ${files.length} customer account fixtures plus the ID token check against ${base}`);
process.exit(failed ? 1 : 0);
