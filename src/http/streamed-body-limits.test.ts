// A body sent in chunks, with no Content-Length, is cut off at the endpoint's cap: the server stops reading there and answers 413, and never
// holds the rest. Each endpoint is reached as a caller who passes its checks, so the body is the only thing in the way.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { customerDepsFromEnv } from "../customer/config.ts";
import { shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

const CHUNK = 64 * 1024;
const TOTAL = 11 * 1024 * 1024;
/** What an endpoint may read before it answers: its cap and the chunk that crossed it. The agent endpoints take 1,000,000 bytes, an admin write 10 MiB. */
const AGENT = 1_000_000 + CHUNK;
const ADMIN = 10 * 1024 * 1024 + CHUNK;

/** A JSON-looking body of TOTAL bytes, streamed a chunk at a time, that counts what the server pulled. */
function streamed() {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= TOTAL) return controller.close();
      const chunk = new Uint8Array(CHUNK).fill(0x20);
      if (pulled === 0) chunk.set(new TextEncoder().encode('{"pad":"'));
      pulled += CHUNK;
      controller.enqueue(chunk);
    },
  }, { highWaterMark: 0 });
  return { body, pulled: () => pulled };
}

describe("chunked bodies over the cap", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  const storefront = "streamed-body-storefront-token";
  const admin = testKey("streamed-body-admin-key");

  before(async () => {
    t = await testDatabase("bodycap");
    const shop = await seedShop(t.db, { stockA: 5 });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(storefront).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    await seedKey(t.db, shop.orgId, admin);
    const email = emailDepsFromEnv({});
    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email, customer: customerDepsFromEnv({ ARCHWAY_CUSTOMER_SECRET: "streamed-body-customer-secret-0123456789" }, email),
      events: { key: "streamed-body-webhook-key", allowInsecure: false, inline: false },
    });
  });
  after(async () => { await t.drop(); });

  const send = async (path: string, headers: Record<string, string>) => {
    const { body, pulled } = streamed();
    const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, duplex: "half" } as RequestInit);
    await res.arrayBuffer();
    return { status: res.status, pulled: pulled() };
  };

  test("the checkout page's consent form", async () => {
    const r = await send("/checkouts/cn/any-cart-token", { origin: "http://localhost" });
    assert.equal(r.status, 413);
    assert.ok(r.pulled <= AGENT, `read ${r.pulled} bytes`);
  });

  test("ACP checkout sessions", async () => {
    const r = await send("/api/acp/checkout_sessions", { Authorization: `Bearer ${storefront}`, "API-Version": "2026-04-17", "Idempotency-Key": "streamed-1" });
    assert.equal(r.status, 413);
    assert.ok(r.pulled <= AGENT, `read ${r.pulled} bytes`);
  });

  test("the UCP MCP endpoint", async () => {
    const r = await send("/api/ucp/mcp", { "X-Shopify-Storefront-Access-Token": storefront });
    assert.equal(r.status, 413);
    assert.ok(r.pulled <= AGENT, `read ${r.pulled} bytes`);
  });

  test("the REST Admin webhook routes", async () => {
    const r = await send("/admin/api/2026-10/webhooks.json", { "x-shopify-access-token": admin });
    assert.equal(r.status, 413);
    assert.ok(r.pulled <= ADMIN, `read ${r.pulled} bytes`);
  });
});
