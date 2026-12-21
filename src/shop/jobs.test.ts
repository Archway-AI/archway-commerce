import assert from "node:assert/strict";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { outbox } from "../db/schema.ts";
import { createShopApp } from "../server.ts";
import { signBody } from "../webhooks/outbox.ts";

test("the scheduler delivers each shop's rows with its own signer and continues past an unavailable shop", async () => {
  const t = await testDatabase("shopjobs");
  try {
    const a = await seedShop(t.db);
    const b = await seedShop(t.db);
    const secrets = new Map([a, b].map(shop => [shop.orgId, randomBytes(32).toString("hex")]));
    const received: string[] = [];
    const cronSecret = randomBytes(32).toString("base64url");
    const dispatcher = (unavailable?: string) => createShopApp(t.db, {
      env: { CRON_SECRET: cronSecret },
      forShop(orgId, _checkout, ops) {
        if (orgId === unavailable) throw new Error("Unavailable shop");
        const secret = secrets.get(orgId)!;
        ops.outbox.config = {
          url: `https://${orgId}.example.org/webhook`, shopDomain: orgId, secret,
          fetch: async (url, init) => {
            const body = String(init?.body);
            const headers = new Headers(init?.headers);
            assert.equal(new URL(String(url)).hostname, orgId + ".example.org");
            assert.equal(JSON.parse(body).orgId, orgId);
            assert.ok(signBody(body, secret) === headers.get("x-shopify-hmac-sha256"));
            received.push(orgId);
            return new Response(null, { status: 204 });
          },
        };
      },
    });
    const path = "/internal/outbox/deliver";
    const auth = { headers: { authorization: "Bearer " + cronSecret } };
    await t.db.insert(outbox).values([a, b].map(({ orgId }) => ({
      orgId, id: randomUUIDv7(), topic: "products/update", payload: { orgId },
    })));
    const degraded = await dispatcher(a.orgId);
    assert.equal((await degraded.request(path)).status, 401);
    assert.equal((await degraded.request(path, auth)).status, 503);
    assert.deepEqual(received, [b.orgId]);
    const healthy = await dispatcher();
    assert.equal((await healthy.request(path, auth)).status, 200);
    assert.deepEqual(received, [b.orgId, a.orgId]);
  } finally {
    await t.drop();
  }
});
