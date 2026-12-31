// Rolling Shopify API version compatibility window (2026-01..2026-10 served as 2026-10 with
// X-Shopify-API-Version: 2026-10), rejection of older/invalid versions, and the narrow Hydrogen
// consentManagement shim on POST /api/unstable/graphql.json.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { customerApp, newClient, signIn, SHOP_ID } from "../customer/test-support.ts";
import { shopPolicies, shopSecrets, shopSettingsRows, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, createShopApp } from "../server.ts";
import { sealSecret } from "../shop/secrets.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { API_VERSION, SUPPORTED_API_VERSIONS, isSupportedApiVersion, publicApiVersions } from "./api-version.ts";

const TOKEN = "api-version-storefront-token";
const ADMIN_TOKEN = "api-version-admin-token";
const supportedVersions = ["2026-01", "2026-04", "2026-07", "2026-10"];
const refusedVersions = ["2024-01", "2024-10", "2025-01", "2025-10", "2027-01", "unstable", "latest", "invalid"];

let t: Awaited<ReturnType<typeof testDatabase>>;
let shopOrgId: string;
let ownerKey: string;
let restoreLog: () => void;

before(async () => {
  restoreLog = setLogSink(() => {});
  t = await testDatabase("apiver");
  const shop = await seedShop(t.db);
  shopOrgId = shop.orgId;
  await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
  await t.db.insert(shopPolicies).values({
    orgId: shop.orgId,
    kind: "privacy",
    legacyId: 4001n,
    title: "Privacy Policy",
    handle: "privacy-policy",
    bodyHtml: "<p>Privacy terms</p>",
  }).onConflictDoNothing();
  ownerKey = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
});
after(async () => { restoreLog(); await t.drop(); });

const assertUnsupported = (
  body: { errors: { message: string; extensions: { code: string; supportedVersion: string; supportedVersions?: string[] } }[] },
  version: string,
) => {
  assert.equal(body.errors[0].extensions.code, "UNSUPPORTED_API_VERSION");
  assert.equal(body.errors[0].extensions.supportedVersion, "2026-10");
  assert.deepEqual(body.errors[0].extensions.supportedVersions, supportedVersions);
  assert.ok(body.errors[0].message.includes(version) && body.errors[0].message.includes("2026-10"), body.errors[0].message);
};

describe("rolling Shopify API version compatibility window", () => {
  test("exports canonical 2026-10 and rolling 2026-01..2026-10 window", () => {
    assert.equal(API_VERSION, "2026-10");
    assert.deepEqual([...SUPPORTED_API_VERSIONS], supportedVersions);
    assert.deepEqual(
      publicApiVersions(),
      supportedVersions.map((handle) => ({ handle, displayName: handle, supported: true })),
    );
    for (const v of supportedVersions) assert.equal(isSupportedApiVersion(v), true, v);
    for (const v of refusedVersions) assert.equal(isSupportedApiVersion(v), false, v);
    assert.equal(isSupportedApiVersion(""), false);
  });

  test("Storefront API accepts 2026-01..2026-10 with X-Shopify-API-Version: 2026-10 and rejects older/invalid versions with 404", async () => {
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    const post = (version: string, headers: Record<string, string> = { "x-shopify-storefront-access-token": TOKEN }) =>
      app.request(`/api/${version}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ query: "{ shop { name } }" }),
      });

    for (const version of supportedVersions) {
      const ok = await post(version);
      assert.equal(ok.status, 200, version);
      assert.equal(ok.headers.get("X-Shopify-API-Version"), "2026-10", version);
      assert.ok(((await ok.json()) as { data: { shop: { name: string } } }).data.shop.name);
    }

    for (const version of refusedVersions) {
      const res = await post(version);
      assert.equal(res.status, 404, version);
      assertUnsupported(await res.json() as never, version);
      assert.equal((await post(version, {})).status, 404, `${version} without a token`);
    }
  });

  test("Admin GraphQL, Admin REST webhooks, and Admin REST shop.json accept 2026-01..2026-10 with X-Shopify-API-Version: 2026-10 and reject older versions", async () => {
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: ADMIN_TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shopOrgId }),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });

    for (const version of supportedVersions) {
      const gql = await app.request(`/admin/api/${version}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey },
        body: JSON.stringify({ query: "{ shop { name } }" }),
      });
      assert.equal(gql.status, 200, `admin graphql ${version}`);
      assert.equal(gql.headers.get("X-Shopify-API-Version"), "2026-10");
      assert.ok(((await gql.json()) as { data: { shop: { name: string } } }).data.shop.name);

      const wh = await app.request(`/admin/api/${version}/webhooks.json`, {
        headers: { "x-shopify-access-token": ownerKey },
      });
      assert.equal(wh.status, 200, `webhooks rest ${version}`);
      assert.equal(wh.headers.get("X-Shopify-API-Version"), "2026-10");

      const shop = await app.request(`/admin/api/${version}/shop.json`, {
        headers: { "x-shopify-access-token": ownerKey },
      });
      assert.equal(shop.status, 200, `shop rest ${version}`);
      assert.equal(shop.headers.get("X-Shopify-API-Version"), "2026-10");
      assert.ok(((await shop.json()) as { shop: { name: string } }).shop.name);
    }

    for (const version of ["2024-10", "2025-10", "unstable", "invalid"]) {
      const gql = await app.request(`/admin/api/${version}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey },
        body: JSON.stringify({ query: "{ shop { name } }" }),
      });
      assert.equal(gql.status, 404, `admin graphql ${version}`);
      assertUnsupported(await gql.json() as never, version);

      const wh = await app.request(`/admin/api/${version}/webhooks.json`, {
        headers: { "x-shopify-access-token": ownerKey },
      });
      assert.equal(wh.status, 404, `webhooks rest ${version}`);
      assertUnsupported(await wh.json() as never, version);

      const shop = await app.request(`/admin/api/${version}/shop.json`, {
        headers: { "x-shopify-access-token": ownerKey },
      });
      assert.equal(shop.status, 404, `shop rest ${version}`);
      assertUnsupported(await shop.json() as never, version);
    }
  });

  test("Customer Account API accepts 2026-01..2026-10 with X-Shopify-API-Version: 2026-10 and rejects older/invalid versions", async () => {
    const c = customerApp(t.db, new FakeStripe());
    const shop = await seedShop(t.db);
    const client = await newClient(t.db, shop.orgId);
    const { tokens } = await signIn(c, client, "version@example.com");
    const post = (version: string, authorization = tokens.access_token) =>
      c.app.request(`/${SHOP_ID}/account/customer/api/${version}/graphql`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body: JSON.stringify({ query: "{ customer { id } }" }),
      });

    for (const version of supportedVersions) {
      const ok = await post(version);
      assert.equal(ok.status, 200, version);
      assert.equal(ok.headers.get("X-Shopify-API-Version"), "2026-10");
      assert.ok(((await ok.json()) as { data: { customer: { id: string } } }).data.customer.id);
    }

    for (const version of refusedVersions) {
      const res = await post(version);
      assert.equal(res.status, 404, version);
      assertUnsupported(await res.json() as never, version);
    }
  });
});

describe("Hydrogen unstable consentManagement shim", () => {
  const hydrogenConsentQuery = `
    query ConsentManagement {
      consentManagement {
        cookies(visitorConsent: {}, origReferrer: "", landingPage: "/") {
          trackingConsentCookie
          cookieDomain
          landingPageCookie
          origReferrerCookie
        }
        customerAccountUrl
      }
    }
  `;

  test("answers tokenless consentManagement queries on POST /api/unstable/graphql.json in both createApp and createShopApp", async () => {
    const single = await createApp(t.db, fakeDeps(new FakeStripe()));
    const multi = await createShopApp(t.db, { env: {} });

    for (const [label, app] of [["createApp", single], ["createShopApp", multi]] as const) {
      const res = await app.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: hydrogenConsentQuery }),
      });
      assert.equal(res.status, 200, label);
      assert.equal(res.headers.get("X-Shopify-API-Version"), "2026-10", label);
      const body = await res.json() as {
        data: {
          consentManagement: {
            cookies: {
              trackingConsentCookie: string | null;
              cookieDomain: string;
              landingPageCookie: string | null;
              origReferrerCookie: string | null;
            };
            customerAccountUrl: string | null;
          };
        };
        errors?: unknown[];
      };
      assert.equal(body.errors, undefined, label);
      assert.deepEqual(body.data.consentManagement, {
        cookies: {
          trackingConsentCookie: null,
          cookieDomain: "127.0.0.1",
          landingPageCookie: null,
          origReferrerCookie: null,
        },
        customerAccountUrl: null,
      });
    }
  });

  test("resolves shop policies when authenticated or on a verified custom domain, and never leaks shop data when unmapped", async () => {
    const multi = await createShopApp(t.db, { env: {} });
    const policyQuery = `
      query {
        consentManagement {
          cookies(visitorConsent: {}) { cookieDomain trackingConsentCookie }
          customerAccountUrl
        }
        shop {
          name
          privacyPolicy { title handle url }
        }
      }
    `;

    // Tokenless on an unmapped IP host: zero tenant data leaked (shop is null)
    const unmapped = await multi.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: policyQuery }),
    });
    assert.equal(unmapped.status, 200);
    const unmappedBody = await unmapped.json() as { data: { consentManagement: { cookies: { cookieDomain: string } }; shop: unknown } };
    assert.equal(unmappedBody.data.consentManagement.cookies.cookieDomain, "127.0.0.1");
    assert.equal(unmappedBody.data.shop, null);

    // With a valid storefront token: returns that shop's policy
    const withToken = await multi.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
      body: JSON.stringify({ query: policyQuery }),
    });
    assert.equal(withToken.status, 200);
    assert.equal(withToken.headers.get("X-Shopify-API-Version"), "2026-10");
    const tokenBody = await withToken.json() as { data: { shop: { name: string; privacyPolicy: { title: string; handle: string } } } };
    assert.ok(tokenBody.data.shop.name);
    assert.equal(tokenBody.data.shop.privacyPolicy.title, "Privacy Policy");
    assert.equal(tokenBody.data.shop.privacyPolicy.handle, "privacy-policy");

    // Tokenless on a verified custom domain: resolves shop by host
    await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'consent.example.test', true) on conflict do nothing", [shopOrgId]);
    const byHost = await multi.request("https://consent.example.test/api/unstable/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: policyQuery }),
    });
    assert.equal(byHost.status, 200);
    const hostBody = await byHost.json() as { data: { consentManagement: { cookies: { cookieDomain: string } }; shop: { name: string; privacyPolicy: { handle: string } } } };
    assert.ok(hostBody.data.shop.name);
    assert.equal(hostBody.data.shop.privacyPolicy.handle, "privacy-policy");

    // Explicitly invalid storefront token is refused with 401
    const badToken = await multi.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": "wrong-token" },
      body: JSON.stringify({ query: hydrogenConsentQuery }),
    });
    assert.equal(badToken.status, 401);
  });

  test("still rejects every other operation on /api/unstable/graphql.json with 404 UNSUPPORTED_API_VERSION", async () => {
    const single = await createApp(t.db, fakeDeps(new FakeStripe()));
    const multi = await createShopApp(t.db, { env: {} });
    const rejectedQueries = [
      "{ shop { name } }",
      "{ consentManagement { customerAccountUrl } products(first: 1) { nodes { id } } }",
      "{ consentManagement { customerAccountUrl } shop { primaryDomain { host } } }",
      "mutation { cartCreate { cart { id } } }",
    ];

    for (const [label, app] of [["createApp", single], ["createShopApp", multi]] as const) {
      for (const query of rejectedQueries) {
        const res = await app.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        });
        assert.equal(res.status, 404, `${label}: ${query}`);
        assertUnsupported(await res.json() as never, "unstable");
      }
    }
  });

  test("rejects exponential diamond fragment DAGs, deep/wide expansions, and duplicate aliased policy body amplification", async () => {
    const multi = await createShopApp(t.db, { env: {} });
    // 20-level binary diamond expands to 2^20 leaves without a field/depth budget
    const diamondFragments: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      diamondFragments.push(`fragment F${i} on QueryRoot { ...F${i + 1} ...F${i + 1} }`);
    }
    diamondFragments.push("fragment F20 on QueryRoot { consentManagement { customerAccountUrl } }");
    const diamondQuery = `query { ...F0 }\n${diamondFragments.join("\n")}`;

    const started = performance.now();
    const diamondRes = await multi.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: diamondQuery }),
    });
    const elapsed = performance.now() - started;
    assert.equal(diamondRes.status, 404);
    assert.ok(elapsed < 500, `diamond fragment rejection took ${elapsed.toFixed(1)}ms`);

    // Duplicate aliased policy body amplification must be rejected
    const aliasedBody = `
      query {
        consentManagement { customerAccountUrl }
        shop {
          privacyPolicy { b1: body b2: body }
        }
      }
    `;
    const aliasedRes = await multi.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
      body: JSON.stringify({ query: aliasedBody }),
    });
    assert.equal(aliasedRes.status, 404);

    // Oversized policy body (> 256 KiB) is refused with MAX_RESPONSE_SIZE_EXCEEDED
    await t.db.insert(shopPolicies).values({
      orgId: shopOrgId,
      kind: "terms_of_service",
      legacyId: 4002n,
      title: "Terms",
      handle: "terms-of-service",
      bodyHtml: "x".repeat(270 * 1024),
    }).onConflictDoNothing();
    const bigRes = await multi.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
      body: JSON.stringify({
        query: "{ consentManagement { customerAccountUrl } shop { termsOfService { body } } }",
      }),
    });
    assert.equal(bigRes.status, 200);
    const bigBody = await bigRes.json() as { errors?: { extensions?: { code?: string } }[] };
    assert.equal(bigBody.errors?.[0]?.extensions?.code, "MAX_RESPONSE_SIZE_EXCEEDED");
  });

  test("returns real customerAccountUrl when configured, enforces tenant rate limiting, allows GET CORS on /api/privacy-settings, and guards non-object variables", async () => {
    const oldSecretsKey = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    try {
      await t.db.insert(shopSettingsRows).values({
        orgId: shopOrgId,
        settings: { "urls.publicUrl": "https://api.consent.example" },
      }).onConflictDoUpdate({
        target: shopSettingsRows.orgId,
        set: { settings: { "urls.publicUrl": "https://api.consent.example" } },
      });
      const { ref: _ref, ...sealed } = sealSecret(shopOrgId, "customer.secret", "s".repeat(40), randomUUID());
      await t.db.insert(shopSecrets).values({ orgId: shopOrgId, ...sealed }).onConflictDoUpdate({
        target: [shopSecrets.orgId, shopSecrets.name],
        set: { ciphertext: sealed.ciphertext, keyId: sealed.keyId },
      });
      await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'consent.example.test', true) on conflict do nothing", [shopOrgId]);

      const multi = await createShopApp(t.db, {
        env: { ARCHWAY_TENANT_RATE_LIMIT_RPM: "2", ARCHWAY_TENANT_RATE_LIMIT_BURST: "2" },
      });

      // Authenticated Storefront request returns the configured customerAccountUrl
      const authed = await multi.request("http://127.0.0.1:4318/api/unstable/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
        body: JSON.stringify({ query: "{ consentManagement { customerAccountUrl } shop { customerAccountUrl } }" }),
      });
      assert.equal(authed.status, 200);
      assert.deepEqual(await authed.json(), {
        data: {
          consentManagement: { customerAccountUrl: "https://api.consent.example/account" },
          shop: { customerAccountUrl: "https://api.consent.example/account" },
        },
      });

      // Tokenless verified-host request also returns real customerAccountUrl and counts toward tenant rate limit
      const byHost = await multi.request("https://consent.example.test/api/unstable/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ consentManagement { customerAccountUrl } }" }),
      });
      assert.equal(byHost.status, 200);
      assert.deepEqual(await byHost.json(), {
        data: { consentManagement: { customerAccountUrl: "https://api.consent.example/account" } },
      });

      // Third request for the same shop within burst=2 is throttled with 429
      const limited = await multi.request("https://consent.example.test/api/unstable/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ consentManagement { customerAccountUrl } }" }),
      });
      assert.equal(limited.status, 429);

      // CORS preflight for GET /api/privacy-settings allows GET in both createApp and createShopApp
      const single = await createApp(t.db, fakeDeps(new FakeStripe()));
      for (const [label, app] of [["createApp", single], ["createShopApp", multi]] as const) {
        const preflight = await app.request("/api/privacy-settings", {
          method: "OPTIONS",
          headers: { origin: "https://storefront.example", "access-control-request-method": "GET" },
        });
        assert.equal(preflight.status, 204, label);
        assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /\bGET\b/, label);
      }

      // Non-object / array variables on /api/2026-10/graphql.json are treated as {} instead of crashing
      for (const badVars of [[], "not-an-object", 42, true]) {
        const res = await single.request("/api/2026-10/graphql.json", {
          method: "POST",
          headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
          body: JSON.stringify({ query: "{ shop { name } }", variables: badVars }),
        });
        assert.equal(res.status, 200, JSON.stringify(badVars));
        const body = await res.json() as { data?: { shop?: { name: string } }; errors?: unknown[] };
        assert.equal(body.errors, undefined, JSON.stringify(badVars));
        assert.ok(body.data?.shop?.name);
      }
    } finally {
      if (oldSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
      else process.env.ARCHWAY_SECRETS_KEY = oldSecretsKey;
    }
  });
});
