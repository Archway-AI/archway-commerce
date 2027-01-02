import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { govRequests, outbox, shops } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { platformShopRoutes } from "./platform.ts";
import { storefrontEndpointUrl } from "./storefront-token.ts";

describe("storefront access token admin API", () => {
  let fixture: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    fixture = await testDatabase("sftoken");
  });

  after(async () => {
    restoreLog();
    await fixture?.drop();
  });

  test("storefrontEndpointUrl uses valid publicUrl or returns null when unset or invalid", () => {
    assert.equal(storefrontEndpointUrl(undefined), null);
    assert.equal(storefrontEndpointUrl(""), null);
    assert.equal(storefrontEndpointUrl("https://shop.example.com/"), `https://shop.example.com/api/${API_VERSION}/graphql.json`);
    assert.equal(storefrontEndpointUrl("https://shop.example.com/commerce"), `https://shop.example.com/commerce/api/${API_VERSION}/graphql.json`);
    assert.equal(storefrontEndpointUrl("https://shop.example.com?bad=1"), null);
    assert.equal(storefrontEndpointUrl("https://user:pass@shop.example.com"), null);
  });

  test("owner GET and rotate work end to end, live Storefront GraphQL accepts the new token and rejects the old one, non-owners get 403, and no secret leaks", async () => {
    const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
    const platform = platformShopRoutes(fixture.db, platformKey);
    const created = await platform.request("/admin/v1/platform/shops", {
      method: "POST",
      headers: { authorization: `Bearer ${platformKey}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ name: "Storefront Token Shop", handle: "sf-token-" + randomUUID().slice(0, 8) }),
    });
    assert.equal(created.status, 201);
    const { orgId, staffKey: ownerKey, storefrontToken: initialToken } = await created.json() as {
      orgId: string;
      staffKey: string;
      storefrontToken: string;
    };

    const staff = await createKey(fixture.db, { orgId, kind: "person", role: "staff", display: "Staff User" });
    const agent = await createKey(fixture.db, { orgId, kind: "agent", display: "Operator Bot", onBehalfOf: staff.id });
    const sharedToken = "shared_" + randomBytes(24).toString("hex");
    const admin = adminRoutes(fixture.db, {
      token: sharedToken,
      tokenOrgId: orgId,
      tokenWrites: true,
      connect: { env: { ARCHWAY_PUBLIC_URL: "https://api.store.example.com/" } },
    });

    const call = (method: string, path: string, key: string, body?: unknown, idem?: string) =>
      admin.request(`/admin/v1/orgs/${orgId}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          ...(idem ? { "idempotency-key": idem } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    for (const key of [staff.key, agent.key, sharedToken]) {
      assert.equal((await call("GET", "/storefront-token", key)).status, 403);
      assert.equal((await call("POST", "/storefront-token/rotate", key, {})).status, 403);
    }

    const initialGetRes = await call("GET", "/storefront-token", ownerKey);
    assert.equal(initialGetRes.status, 200);
    const initialGetText = await initialGetRes.text();
    const initialGet = JSON.parse(initialGetText) as { configured: boolean; endpointUrl: string | null; apiVersion: string };
    assert.deepEqual(initialGet, {
      configured: true,
      endpointUrl: `https://api.store.example.com/api/${API_VERSION}/graphql.json`,
      apiVersion: API_VERSION,
    });
    const initialSha = createHash("sha256").update(initialToken).digest("hex");
    assert.equal(initialGetText.includes(initialToken), false);
    assert.equal(initialGetText.includes(initialSha), false);

    const unsetAdmin = adminRoutes(fixture.db, { connect: { env: {} } });
    const unsetGet = await (await unsetAdmin.request(`/admin/v1/orgs/${orgId}/storefront-token`, {
      headers: { authorization: `Bearer ${ownerKey}` },
    })).json() as { configured: boolean; endpointUrl: string | null; apiVersion: string };
    assert.equal(unsetGet.endpointUrl, null);

    const rotateKey = randomUUID();
    const rotatedRes = await call("POST", "/storefront-token/rotate", ownerKey, {}, rotateKey);
    assert.equal(rotatedRes.status, 200, await rotatedRes.clone().text());
    const rotated = await rotatedRes.json() as { token: string; endpointUrl: string | null; apiVersion: string };
    assert.match(rotated.token, /^cmpub_[0-9a-f]{48}$/);
    assert.equal(rotated.apiVersion, API_VERSION);
    assert.equal(rotated.endpointUrl, `https://api.store.example.com/api/${API_VERSION}/graphql.json`);
    assert.notEqual(rotated.token, initialToken);

    const newSha = createHash("sha256").update(rotated.token).digest("hex");
    const [shopRow] = await fixture.db.select({ sha: shops.storefrontTokenSha256 }).from(shops).where(eq(shops.orgId, orgId));
    assert.equal(shopRow.sha, newSha);

    const replayedRes = await call("POST", "/storefront-token/rotate", ownerKey, {}, rotateKey);
    assert.equal(replayedRes.status, 200);
    const replayed = await replayedRes.json() as Record<string, unknown>;
    assert.equal("token" in replayed, false);
    assert.equal(replayed.apiVersion, API_VERSION);

    const afterGetText = await (await call("GET", "/storefront-token", ownerKey)).text();
    assert.equal(afterGetText.includes(rotated.token), false);
    assert.equal(afterGetText.includes(newSha), false);

    const ledgerRows = await fixture.db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
    const ledgerText = JSON.stringify(ledgerRows);
    assert.equal(ledgerText.includes(rotated.token), false);
    assert.equal(ledgerText.includes(newSha), false);

    const outboxRows = await fixture.db.select().from(outbox).where(eq(outbox.orgId, orgId));
    const outboxText = JSON.stringify(outboxRows);
    assert.equal(outboxText.includes(rotated.token), false);
    assert.equal(outboxText.includes(newSha), false);

    const shopApp = await createShopApp(fixture.db);
    const gql = (token: string) => shopApp.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
      body: JSON.stringify({ query: "{ shop { name } }" }),
    });
    assert.equal((await gql(initialToken)).status, 401);
    const okRes = await gql(rotated.token);
    assert.equal(okRes.status, 200, await okRes.clone().text());
    const okBody = await okRes.json() as { data?: { shop?: { name?: string } }; errors?: unknown };
    assert.equal(okBody.errors, undefined);
    assert.equal(okBody.data?.shop?.name, "Storefront Token Shop");
  });
});
