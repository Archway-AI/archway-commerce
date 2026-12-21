// P1-8: an agent completes only the total it was shown. Buyer details sent with `complete` can move the price (an email that has already used a
// once-per-customer code drops it); the session is then shown again with the new total and nothing is charged.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { discountCodes, orders, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = Record<string, any>;
const ADDRESS = { name: "Ada Lovelace", line_one: "1 Main St", city: "Toronto", state: "ON", country: "CA", postal_code: "M5V 1A1" };

describe("ACP complete with buyer details that change the total", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  const token = "acp-quote-storefront-token";
  let seq = 0;
  const acp = async (path: string, body: unknown) => {
    const res = await app.request(path, {
      method: "POST", body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, "API-Version": "2026-04-17", "ACP-Agent-Profile": "https://agent.example/acp/profile.json", "Content-Type": "application/json", "Idempotency-Key": `acp-quote-${++seq}` },
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const total = (session: Json) => session.totals.find((x: Json) => x.type === "total").amount as number;
  const pay = (spt: string) => ({ handler_id: "card_tokenized", instrument: { type: "card", credential: { type: "spt", token: spt } } });

  before(async () => {
    t = await testDatabase("acpquote");
    shop = await seedShop(t.db, { stockA: 5, stockB: 100, flatShippingMinor: 500n });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    await t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), code: "ACPONCE50", kind: "percentage", percentOff: "50.00", oncePerCustomer: true });
    app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
  });
  after(async () => { await settleBackgroundEmails(); await t.drop(); });

  test("shows the new total and charges nothing", async () => {
    // The buyer uses the code once.
    const first = await acp("/api/acp/checkout_sessions", {
      line_items: [{ id: shop.B.gid, quantity: 1 }], buyer: { email: "repeat@example.com" }, fulfillment_details: { name: "Ada", address: ADDRESS }, discounts: { codes: ["ACPONCE50"] },
    });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(total(first.json), 1000);
    assert.equal((await acp(`/api/acp/checkout_sessions/${first.json.id}/complete`, { payment_data: pay("spt_test_quote_first") })).json.status, "completed");

    // A second session with no email is quoted with the discount.
    const second = await acp("/api/acp/checkout_sessions", {
      line_items: [{ id: shop.B.gid, quantity: 1 }], fulfillment_details: { name: "Ada", address: ADDRESS }, discounts: { codes: ["ACPONCE50"] },
    });
    assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.equal(total(second.json), 1000, "quoted: 10.00 less half, plus 5.00 shipping");

    // Completing it as the same buyer drops the discount: the agent is shown 15.00, and no order is made.
    const done = await acp(`/api/acp/checkout_sessions/${second.json.id}/complete`, { buyer: { email: "repeat@example.com" }, payment_data: pay("spt_test_quote_second") });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.notEqual(done.json.status, "completed", "nothing was charged for a total the agent was not shown");
    assert.equal(total(done.json), 1500);
    assert.ok(done.json.messages.some((m: Json) => m.code === "total_changed" || /total/i.test(m.content ?? "")), JSON.stringify(done.json.messages));
    const placed = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.email, "repeat@example.com")));
    assert.equal(placed.length, 1, "only the first order exists");

    // Completing again, now that the agent has seen 15.00, charges 15.00.
    const again = await acp(`/api/acp/checkout_sessions/${second.json.id}/complete`, { payment_data: pay("spt_test_quote_third") });
    assert.equal(again.json.status, "completed", JSON.stringify(again.json));
    const [, repeated] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.email, "repeat@example.com"))).orderBy(orders.number);
    assert.equal(repeated.totalMinor, 1500n);
  });
});
