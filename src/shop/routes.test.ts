// Every route of the server decides its shop through src/shop/resolve.ts, or says in src/shop/route-classes.ts why it does not.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { API_VERSION } from "../http/api-version.ts";
import { orgs } from "../db/schema.ts";
import { createKey, personById } from "../governance/keys.ts";
import type { PersonKey } from "../governance/keys.ts";
import { COOKIE, sessionValue } from "../orders/session.ts";
import { createApp, createShopApp, opsDepsFromEnv } from "../server.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { sourceFiles, withoutComments } from "./files.ts";
import { classOf } from "./route-classes.ts";
import { observeResolutions, requestShop } from "./resolve.ts";
import type { Via } from "./resolve.ts";

const ORG = "00000000-0000-4000-8000-000000000042";
const ADMIN_TOKEN = "admin-token-for-the-route-walk";
const env = { ARCHWAY_CUSTOMER_SECRET: "c".repeat(40), ARCHWAY_ADMIN_TOKEN: ADMIN_TOKEN, CRON_SECRET: "cron-secret-for-the-route-walk" };

/** A concrete path for a route as declared: `:orgId` becomes an org id, a constrained parameter a value that fits. */
function concrete(path: string): string {
  return path.replace(/:(\w+)(\{(?:[^{}]|\{[^{}]*\})*\})?/g, (_m, name: string, constraint: string | undefined) => {
    if (path.startsWith("/account/") && (name === "number" || name === "id")) return "1";
    if (path.startsWith("/account/") && name === "action" && constraint) return constraint.slice(1, -1).split("|")[0];
    if (name === "provider" && path.startsWith("/webhooks/shipping/")) return "shipengine";
    if (name === "provider" && path.startsWith("/webhooks/fraud/")) return "signifyd";
    if (name === "orgId") return ORG;
    if (name === "version") return API_VERSION;
    if (name === "provider") return "stripe";
    if (name === "platform") return "google";
    if (name === "sitemapFile") return "sitemap_products_1.xml";
    if (name === "file") return path.includes("/feeds/") ? "products.csv" : "checkout.js";
    if (name === "shopId" || name === "legacyId" || name === "spec") return name === "spec" ? "1:1" : "1";
    return "x";
  });
}

/** What the walk sends. A body the route checks before it reads its credential has to be one it accepts. */
/** A person signed in to the orders pages (a session is a person's key, not the shared token). Set in `before`. */
let person: PersonKey;

function probe(method: string, path: string): RequestInit {
  const headers: Record<string, string> = { "content-type": "application/json", cookie: `${COOKIE}=${sessionValue(person)}` };
  const body = method === "GET" || method === "DELETE" ? undefined
    : path === "/api/collect" ? JSON.stringify({ consent: { analytics: true }, events: [{}] })
    : path.includes("/oauth/token") ? "grant_type=authorization_code&client_id=walk" : "{}";
  if (path.includes("/oauth/token")) headers["content-type"] = "application/x-www-form-urlencoded";
  return { method, headers, body };
}

describe("every route finds its shop in one place", () => {
  let app: Hono;
  let production: Hono;
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => {
    t = await testDatabase("routes");
    production = await createShopApp(t.db);
    app = await createApp(t.db, undefined, opsDepsFromEnv(env, t.db)) as unknown as Hono;
    await t.db.insert(orgs).values({ id: ORG, name: "Route walk" }).onConflictDoNothing();
    const { id } = await createKey(t.db, { orgId: ORG, kind: "person", display: "route walk", role: "owner" });
    person = (await personById(t.db, ORG, id))!;
  });
  after(() => t.drop());

  test("express checkout and its preflights select only the verified host's shop", async () => {
    const { orgId } = await seedShop(t.db);
    await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'checkout.test', true)", [orgId]);
    for (const path of ["config", "quote", "session"]) {
      for (const method of ["OPTIONS", path === "config" ? "GET" : "POST"]) {
        const select = (host: string) => requestShop(t.db, new Request(`https://${host}/checkout/express/${path}?orgId=${ORG}`, {
          method, headers: { "x-forwarded-host": "checkout.test" },
        }));
        assert.deepEqual(await select("checkout.test"), { kind: "shop", orgId });
        assert.deepEqual(await select("unknown.test"), { kind: "refused", status: 404 });
      }
    }
  });

  const declared = (): { method: string; path: string }[] => {
    const seen = new Map<string, { method: string; path: string }>();
    for (const r of [...app.routes, ...production.routes]) if (r.method !== "ALL") seen.set(`${r.method} ${r.path}`, { method: r.method, path: r.path });
    return [...seen.values()];
  };

  test("tips, zero-due checkout confirmations, and printable receipts require buyer capabilities", () => {
    assert.ok("capability" in classOf("POST", "/checkouts/cn/:token/tip")!);
    assert.ok("capability" in classOf("POST", "/checkouts/cn/:token/complete")!);
    assert.ok("capability" in classOf("POST", "/checkout/:token/complete")!);
    assert.ok("capability" in classOf("GET", "/orders/status/:orgId/:legacyId{[0-9]{1,18}}/receipt")!);
  });

  test("discovery, readiness, and playground routes are shopless", () => {
    for (const path of ["/", "/health", "/ready", "/playground"]) {
      assert.ok(declared().some(route => route.method === "GET" && route.path === path), `missing GET ${path}`);
      assert.ok("shopless" in classOf("GET", path)!, `GET ${path} must be shopless`);
    }
  });

  test("payment authorization and landed cost gate actions resolve through the staff key", () => {
    for (const action of ["capture", "void", "landed-cost/waive", "landed-cost/recommit"]) {
      const path = `/admin/v1/orgs/:orgId/orders/:orderId/${action}`;
      assert.ok(declared().some(route => route.method === "POST" && route.path === path));
      assert.deepEqual(classOf("POST", path), { via: "staffKey" });
    }
  });

  test("dispute evidence resolves through the shop staff key", () => {
    const path = "/admin/v1/orgs/:orgId/finance/disputes/:disputeId/evidence";
    assert.ok(declared().some(route => route.method === "POST" && route.path === path));
    assert.deepEqual(classOf("POST", path), { via: "staffKey" });
  });

  test("routing and acceptance resolve through the shop staff key", () => {
    const routes = declared().filter(r => r.path.startsWith("/admin/v1/orgs/:orgId/payments/"));
    const paths = routes.map(r => `${r.method} ${r.path.slice("/admin/v1/orgs/:orgId/payments/".length)}`).sort();
    assert.deepEqual(paths, ["GET acceptance", "GET reconciliation", "GET routing-rules", "POST paypal-connect/complete", "POST paypal-connect/disconnect", "POST paypal-connect/start", "POST paypal-connect/verify", "POST reconciliation/:operationId/resolve", "POST routing-rules", "POST routing-rules/:ruleId/retire", "POST stripe-connect/complete", "POST stripe-connect/disconnect", "POST stripe-connect/start", "POST stripe-connect/verify"]);
    for (const { method, path } of routes) assert.deepEqual(classOf(method, path), { via: "staffKey" });
  });

  test("both hosted card webhooks resolve only by the URL shop", async () => {
    for (const provider of ["nmi", "authorizenet"]) {
      const path = `/webhooks/payments/${provider}/${ORG}`;
      const seen = new Set<Via>();
      const stop = observeResolutions(via => seen.add(via));
      try {
        const res = await production.request(path, probe("POST", path));
        await res.arrayBuffer();
        assert.ok(res.status >= 400);
      } finally { stop(); }
      assert.deepEqual([...seen], ["stripeWebhook"]);
    }
  });

  test("every route is classified by exactly one row", () => {
    const unclassified = declared().filter((r) => !classOf(r.method, r.path)).map((r) => `${r.method} ${r.path}`);
    assert.deepEqual(unclassified, [], "add the route to src/shop/route-classes.ts, saying how it finds its shop");
  });

  test("the production dispatcher selects a shop for every declared shop route", async () => {
    for (const { method, path } of declared()) {
      const klass = classOf(method, path)!;
      const expected = "via" in klass ? klass.via : "capability" in klass ? "capability" : "host" in klass ? "host" : undefined;
      const seen = new Set<Via>();
      const stop = observeResolutions(via => seen.add(via));
      try {
        const response = await production.request(concrete(path), probe(method, path));
        await response.arrayBuffer();
      } finally { stop(); }
      assert.deepEqual([...seen], expected ? [expected] : [], method + " " + path);
    }
  });

  test("a route resolves its shop through the function its row names, and through no other", async () => {
    const wrong: string[] = [];
    let walked = 0;
    for (const { method, path } of declared()) {
      // These deployment routes live only on the dispatcher exercised above.
      if (path.startsWith("/admin/v1/platform/") || path === "/admin/v1/session/console-exchange") continue;
      const klass = classOf(method, path)!;
      const seen = new Set<Via>();
      const stop = observeResolutions((via) => seen.add(via));
      try {
        const res = await app.request(concrete(path), probe(method, path));
        await res.arrayBuffer();
      } finally { stop(); }
      walked++;
      const expected = "via" in klass ? [klass.via] : [];
      if (seen.size !== expected.length || expected.some((v) => !seen.has(v))) wrong.push(`${method} ${path}: expected [${expected}] got [${[...seen]}]`);
    }
    assert.ok(walked > 200, `walked ${walked} routes`);
    assert.deepEqual(wrong, []);
  });
});

describe("the lookups that decide a shop are called only from src/shop/resolve.ts", () => {
  // Each primitive is defined in its own module and may be called there, in its tests, and from resolve.ts.
  const PRIMITIVES: [string, RegExp, string[]][] = [
    ["storefront token lookup", /\bfindOrgByStorefrontToken\s*\(/, ["src/catalog/port.ts"]],
    ["customer session lookup", /\bprincipalOf\s*\(/, ["src/customer/store.ts"]],
    ["customer client lookup", /\bfindClient\s*\(/, ["src/customer/store.ts"]],
    ["staff sign-in lookup", /\bpersonForSignIn\s*\(/, ["src/governance/keys.ts"]],
    ["staff key lookup", /\bactorForKey\s*\(/, ["src/governance/keys.ts"]],
    ["the deployment's default shop", /\bARCHWAY_SHOP_ORG_ID\b/, ["src/shop/env-classification.ts"]],
  ];
  const code = sourceFiles("src", "scripts").filter((f) => !f.path.endsWith(".test.ts") && !f.path.endsWith("test-support.ts")).map((f) => ({ path: f.path, code: withoutComments(f.text) }));
  for (const [name, pattern, definedIn] of PRIMITIVES) {
    test(name, () => {
      const offenders = code.filter((f) => pattern.test(f.code) && f.path !== "src/shop/resolve.ts" && !definedIn.includes(f.path)).map((f) => f.path);
      assert.deepEqual(offenders, [], "go through a function of src/shop/resolve.ts");
    });
  }
});
