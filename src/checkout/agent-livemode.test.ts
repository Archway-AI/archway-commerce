// VFD1 LOW, through the production dispatcher (createShopApp): the Stripe mode of the shop's own key, not the deployment's key or flag, decides whether the
// ACP test vault exists for that shop. One deployment (a test key and the vault switch on) serves two shops: one with its own live key, one without.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { shops, shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { eq } from "drizzle-orm";
import { createShopApp } from "../server.ts";
import { sealSecret } from "../shop/secrets.ts";
import { FakeStripe, seedShop, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("the shop's own Stripe mode gates the vault (production dispatch)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let live: Shop;
  let plain: Shop;
  let app: { fetch: (req: Request) => Promise<Response> | Response };
  const original = process.env.ARCHWAY_SECRETS_KEY;
  const TOKENS = { live: "livemode-shop-storefront-token", plain: "testmode-shop-storefront-token" };

  before(async () => {
    t = await testDatabase("aglm");
    live = await seedShop(t.db, { stockA: 10 });
    plain = await seedShop(t.db, { stockA: 10 });
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    for (const [shop, token, url] of [[live, TOKENS.live, "https://live.shop.test"], [plain, TOKENS.plain, "https://plain.shop.test"]] as const) {
      await t.db.update(shops).set({ storefrontTokenSha256: sha(token) }).where(eq(shops.orgId, shop.orgId));
      await t.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: { "urls.publicUrl": url, "urls.storefrontUrl": url, "stripe.publishableKey": "pk_test_fixture" } });
    }
    // Only the first shop has its own key, and it is a live one. (Live payments stay off without ARCHWAY_ALLOW_LIVE_STRIPE; the mode is what the gate reads.)
    const { keyId, ciphertext } = sealSecret(live.orgId, "stripe.secretKey", "sk_live_fixture_for_the_gate_test", "aglm-fixture");
    await t.db.insert(shopSecrets).values({ orgId: live.orgId, name: "stripe.secretKey", keyId, ciphertext });
    const fake = new FakeStripe();
    app = await createShopApp(t.db, {
      env: { ARCHWAY_ACP_TEST_VAULT: "1", STRIPE_SECRET_KEY: "sk_test_deployment_key" },
      forShop(_orgId, checkout) { checkout.stripe = fake; },
    });
  });
  after(async () => {
    if (original === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = original;
    await t.drop();
  });

  const acp = (token: string, method: string, path: string, body?: unknown) => app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "API-Version": "2026-04-17", "Content-Type": "application/json", "Idempotency-Key": `lm-${Math.random()}` }, body: body ? JSON.stringify(body) : undefined,
  }));
  const mint = (token: string, shop: Shop) => acp(token, "POST", "/api/acp/agentic_commerce/delegate_payment", {
    payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
    allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: "chk_x", merchant_id: shop.orgId, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
    risk_signals: [],
  });

  test("the shop with its own live key has no vault, though the deployment key is a test key and the switch is on", async () => {
    const res = await mint(TOKENS.live, live);
    assert.equal(res.status, 404, await res.text());
  });

  test("the shop without its own key has the vault (the deployment key is a test key)", async () => {
    const res = await mint(TOKENS.plain, plain);
    assert.notEqual(res.status, 404, await res.text());
  });
});
