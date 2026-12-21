// Settings end-to-end engine: the real Commerce engine on its own database, with a shop whose settings screens have something to show.
// Seeds definitions, domains, Stripe details and pixel events through the real admin API (and the same table rows the engine writes), then serves.
import { randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { writeFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../../../src/admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop } from "../../../src/checkout/test-support.ts";
import { createDb } from "../../../src/db/client.ts";
import * as cm from "../../../src/db/schema.ts";
import { emailDepsFromEnv } from "../../../src/email/config.ts";
import { createKey } from "../../../src/governance/keys.ts";
import { createApp } from "../../../src/server.ts";
import { outboxDepsFromEnv } from "../../../src/webhooks/outbox.ts";
import { assertE2eDatabase } from "./e2e-database-guard.mjs";

const DATABASE_URL = process.env.DATABASE_URL;
assertE2eDatabase(DATABASE_URL);
const PORT = Number(process.env.ENGINE_PORT ?? 4792);
const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-set2-e2e-fixture.json";
process.env.ARCHWAY_SECRETS_KEY ??= randomBytes(32).toString("base64");

const { db } = createDb(DATABASE_URL);
const stripe = new FakeStripe();
const app = await createApp(db, fakeDeps(stripe), {
  admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: "e2e-local-admin-token-only" }),
  outbox: outboxDepsFromEnv({}),
  email: emailDepsFromEnv({}),
});

const shop = await seedShop(db, { stockA: 25, flatShippingMinor: 500n });
await db.update(cm.shops).set({ name: "Archway Goods", currency: "USD" }).where(eq(cm.shops.orgId, shop.orgId));
const owner = await createKey(db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
const staff = await createKey(db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
const agent = await createKey(db, { orgId: shop.orgId, kind: "agent", display: "Ops Bot", onBehalfOf: staff.id });

async function call(key, method, path, body) {
  const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}
async function must(key, method, path, body, ok = [200, 201]) {
  const r = await call(key, method, path, body);
  if (!ok.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

// Settings: where the store lives, Stripe details and server destinations. Secret values are random and never printed.
await must(owner.key, "PATCH", "/settings", {
  urls: { storefrontUrl: "https://shop.archwaygoods.example", publicUrl: "https://commerce.archwaygoods.example", shopDomain: "archway-goods.myshopify.com" },
  stripe: { publishableKey: "pk_test_" + randomBytes(10).toString("hex"), settlementCurrency: "USD" },
  serverEvents: { ga4MeasurementId: "G-ARCHWAY01", metaPixelId: "1234567890" },
});
await must(owner.key, "POST", "/settings/secrets", { name: "stripe.secretKey", value: "sk_test_" + randomBytes(12).toString("hex") });
await must(owner.key, "POST", "/settings/secrets", { name: "stripe.webhookSecret", value: "whsec_" + randomBytes(12).toString("hex") });

// Domains are bound by the platform; the same rows it writes.
await db.insert(cm.shopDomains).values([
  { orgId: shop.orgId, host: "www.archwaygoods.example", verified: true },
  { orgId: shop.orgId, host: "shop.archwaygoods.example", verified: false },
  { orgId: shop.orgId, host: "old.archwaygoods.example", verified: false },
]);

// Definitions through the real routes.
const def = (body) => must(owner.key, "POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "specs", ...body });
await def({ key: "sku_code", name: "SKU code", description: "Our internal code", type: "single_line_text_field", pin: true, validations: [{ name: "regex", value: "^[A-Z]{2}-\\d{4}$" }], capabilities: { uniqueValues: { enabled: true } } });
await def({ key: "fabric", name: "Fabric", type: "single_line_text_field", pin: true, validations: [{ name: "choices", value: JSON.stringify(["Cotton", "Linen", "Wool"]) }] });
await def({ key: "care_steps", name: "Care steps", type: "list.single_line_text_field", validations: [{ name: "list.max", value: "6" }] });
await def({ key: "weight_grams", name: "Weight in grams", type: "number_integer", access: { storefront: "NONE" }, validations: [{ name: "min", value: "1" }, { name: "max", value: "5000" }] });
await must(owner.key, "POST", "/metafield-definitions", { ownerType: "COLLECTION", namespace: "custom", key: "season", name: "Season", type: "single_line_text_field" });
await must(owner.key, "POST", "/metaobject-definitions", {
  type: "size_chart", name: "Size chart", description: "Measurements for one garment", displayNameKey: "label",
  fieldDefinitions: [
    { key: "label", name: "Label", type: "single_line_text_field", required: true, description: "Shown in the picker", validations: [{ name: "max", value: "10" }] },
    { key: "chest", name: "Chest in cm", type: "number_integer", validations: [{ name: "min", value: "50" }] },
  ],
});
await must(owner.key, "POST", "/metaobjects", { type: "size_chart", handle: "medium", fields: { label: "M", chest: "96" } });
await must(owner.key, "POST", "/metaobjects", { type: "size_chart", handle: "large", fields: { label: "L", chest: "104" }, status: "draft" });

// Browser events the pixel would have sent in the last days.
const at = (days) => new Date(Date.now() - days * 24 * 3_600_000);
const names = ["page_viewed", "page_viewed", "page_viewed", "product_viewed", "product_viewed", "product_added_to_cart"];
await db.insert(cm.events).values(names.map((name, i) => ({ orgId: shop.orgId, id: randomUUIDv7(), eventId: `e2e-${i}-${randomUUID()}`, name, source: "browser", occurredAt: at(i / 2 + 0.1), context: {}, data: {} })));

writeFileSync(FIXTURE_FILE, JSON.stringify({ orgId: shop.orgId, keys: { owner: owner.key, staff: staff.key, agent: agent.key } }, null, 2), { mode: 0o600 });
serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, () => console.log(`E2E_ENGINE_READY port=${PORT}`));
