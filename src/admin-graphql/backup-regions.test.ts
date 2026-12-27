import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { fakeDeps, FakeStripe } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, outbox, shops } from "../db/schema.ts";
import { cartIn, marketWorld, startCheckout } from "../markets/test-support.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { hydrogenRoutes } from "../hydrogen/routes.ts";
import { createApp as server } from "../server.ts";

const region = "id name createdAt ... on MarketRegionCountry { code currency { currencyCode } }";
const read = `{ backupRegion { ${region} } availableBackupRegions { ${region} } }`;
const change = `mutation($code:CountryCode!) { backupRegionUpdate(region:{countryCode:$code}) {
  backupRegion { ${region} } userErrors { field code message }
} }`;

async function call(w: OrderWorld, query: string, variables: Json = {}, token = ADMIN_TOKEN, key: string = crypto.randomUUID()) {
  const response = await w.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ query, variables }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as Json;
  return { ...body, request: response.headers.get("x-governance-request") } as Json;
}

const events = (w: OrderWorld) => w.db.select().from(outbox)
  .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "markets_backup_region/update")));

test("the backup country prices unmatched visits without expanding checkout destinations", async t => {
  const w = await marketWorld("regionchoice", { shippingCountries: ["CA", "FR", "GB", "US"] });
  t.after(() => w.done());
  const before = await call(w, read);
  assert.equal(before.errors, undefined, JSON.stringify(before.errors));
  assert.equal(before.data.backupRegion.code, "US");
  const available = before.data.availableBackupRegions;
  assert.deepEqual(available.map((r: Json) => r.code).sort(), ["CA", "GB", "US"]);
  const ca = available.find((r: Json) => r.code === "CA");
  const first = await call(w, change, { code: "CA" }, ADMIN_TOKEN, "canadian");
  assert.deepEqual(first.data.backupRegionUpdate, { backupRegion: ca, userErrors: [] });
  assert.deepEqual((await call(w, change, { code: "CA" }, ADMIN_TOKEN, "canadian")).data, first.data);
  const conflict = await call(w, change, { code: "GB" }, ADMIN_TOKEN, "canadian");
  assert.match(conflict.data.backupRegionUpdate.userErrors[0].message, /different parameters/);
  assert.deepEqual((await call(w, read)).data.backupRegion, ca);
  assert.deepEqual((await events(w)).map(r => r.payload), [{ admin_graphql_api_id: ca.id.replace("/MarketRegionCountry/", "/MarketRegion/"), code: "CA" }]);
  const result = await call(w, `query($region:ID!){
    node(id:$region){ ... on MarketRegionCountry { ${region} } }
    marketsResolvedValues(buyerSignal:{countryCode:FR}) {
      currencyCode priceInclusivity { taxesIncluded dutiesIncluded }
      catalogs(first:2){ nodes { priceList { currency } } }
      webPresences(first:2){ nodes { markets(first:2) { nodes { id } } } }
    }
  }`, { region: ca.id });
  assert.equal(result.errors, undefined, JSON.stringify(result.errors));
  assert.deepEqual(result.data.node, ca);
  assert.deepEqual(result.data.marketsResolvedValues, {
    currencyCode: "CAD", priceInclusivity: { taxesIncluded: false, dutiesIncluded: false },
    catalogs: { nodes: [{ priceList: { currency: "CAD" } }] },
    webPresences: { nodes: [{ markets: { nodes: [{ id: w.ca.id }] } }] },
  });

  const token = "storefront-backup-test";
  await w.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, w.shop.orgId));
  const storefront = await server(w.db, fakeDeps(new FakeStripe()));
  for (const context of ["@inContext(country:FR)", ""]) {
    const response = await storefront.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query: `query ${context} { localization { country { isoCode currency { isoCode } } market { handle } }
        product(handle:"tee") { priceRange { minVariantPrice { amount currencyCode } } } }` }),
    });
    const body = await response.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.equal(body.data.localization.country.isoCode, "CA");
    assert.equal(body.data.localization.country.currency.isoCode, "CAD");
    assert.equal(body.data.localization.market.handle, w.ca.handle);
    assert.equal(body.data.product.priceRange.minVariantPrice.currencyCode, "CAD");
  }

  const lines = [{ variant: w.shop.B, quantity: 1 }];
  const visitor = await cartIn(w, "FR", lines);
  assert.equal(visitor.cart.currency, "CAD");
  assert.equal(visitor.pricing.subtotalMinor, 1500n);
  const denied = await w.app.request(`/checkout/${visitor.credentials.token}?key=${visitor.credentials.key}`);
  assert.ok(denied.status >= 400 && denied.status < 500, String(denied.status));
  assert.equal(w.stripe.sessions.size, 0);
  assert.equal((await cartIn(w, "GB", lines)).cart.currency, "GBP");
});

test("permissions, delayed approval, invalid regions and deactivation preserve a usable backup", async t => {
  const w = await marketWorld("regionedits");
  t.after(() => w.done());
  const org = w.shop.orgId;
  const tokenWith = (scope: string) => withTx(w.db, async tx => {
    const app = await createApp(tx, org, { title: `Backup ${scope}`, kind: "custom", scopes: [scope] }, "test");
    return (await installApp(tx, org, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
  });
  assert.equal((await call(w, read, {}, await tokenWith("read_products"))).errors[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await call(w, change, { code: "GB" }, await tokenWith("read_markets"))).errors[0].extensions.code, "ACCESS_DENIED");
  const invalid = await call(w, change, { code: "FR" });
  assert.deepEqual(invalid.data.backupRegionUpdate.userErrors[0].field, ["region", "countryCode"]);
  assert.equal((await events(w)).length, 0);
  const pending = await call(w, change, { code: "GB" }, await tokenWith("write_markets"));
  assert.equal(pending.data.backupRegionUpdate.userErrors[0].code, "PENDING_APPROVAL");
  assert.ok(pending.request);
  assert.equal((await call(w, change, { code: "CA" })).data.backupRegionUpdate.backupRegion.code, "CA");
  await w.ok("POST", `/approvals/${pending.request}/approve`, {});
  const [receipt] = await w.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
  assert.equal(receipt.status, "failed");
  assert.equal((await call(w, read)).data.backupRegion.code, "CA");
  const edit = `mutation($id:ID!, $status:MarketStatus!) { marketUpdate(id:$id,input:{status:$status}) { userErrors { code } } }`;
  assert.deepEqual((await call(w, edit, { id: w.ca.id, status: "DRAFT" })).data.marketUpdate.userErrors, []);
  const after = (await call(w, read)).data;
  assert.equal(after.backupRegion.code, "US");
  assert.ok(!after.availableBackupRegions.some((r: Json) => r.code === "CA"));
  assert.equal((await call(w, change, { code: "CA" })).data.backupRegionUpdate.userErrors[0].code, "REGION_NOT_FOUND");
  assert.deepEqual((await call(w, edit, { id: w.ca.id, status: "ACTIVE" })).data.marketUpdate.userErrors, []);
  assert.equal((await call(w, read)).data.backupRegion.code, "US");
  assert.deepEqual((await events(w)).map(r => (r.payload as Json).code), ["CA", "US"]);
});

test("versioned changes share one winner and removing that country restores the home region", async t => {
  const w = await marketWorld("regionrace");
  t.after(() => w.done());
  const before = await w.ok("GET", "/backup-region", undefined);
  const unchanged = await call(w, "mutation { backupRegionUpdate { backupRegion { id } userErrors { code } } }");
  assert.equal(unchanged.data.backupRegionUpdate.backupRegion.id, (await call(w, read)).data.backupRegion.id);
  await w.ok("PUT", "/backup-region", { countryCode: "US", expectedVersion: before.version });
  assert.equal((await events(w)).length, 0);
  const results = await Promise.all(["GB", "CA"].map(countryCode =>
    w.admin("PUT", "/backup-region", { countryCode, expectedVersion: before.version })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const saved = await w.ok("GET", "/backup-region", undefined);
  assert.equal(saved.version, before.version + 1);
  assert.equal(saved.countryCode, results[0].status === 200 ? "GB" : "CA");
  const target = saved.countryCode === "GB" ? w.gb : w.ca;
  const market = (await w.ok("GET", `/markets/${target.uuid}`, undefined)).market;
  await w.ok("PATCH", `/markets/${target.uuid}`, { expectedVersion: market.version, regions: [{ countryCode: "DE" }] });
  assert.equal((await call(w, read)).data.backupRegion.code, "US");
  assert.deepEqual((await events(w)).map(r => (r.payload as Json).code), [saved.countryCode, "US"]);
});

test("an unhinted cart checks out at home and a browsing backup cannot change Admin draft taxes", async t => {
  const w = await marketWorld("regionhome");
  t.after(() => w.done());
  assert.deepEqual((await call(w, change, { code: "GB" })).data.backupRegionUpdate.userErrors, []);
  const calculate = `mutation($input:DraftOrderInput!) {
    draftOrderCalculate(input:$input) { calculatedDraftOrder { taxesIncluded } userErrors { message } }
  }`;
  for (const countryCode of [undefined, "FR", "US", "GB"]) {
    const input = { lineItems: [{ variantId: w.shop.A.gid, quantity: 1 }], ...(countryCode && { shippingAddress: { countryCode } }) };
    const result = (await call(w, calculate, { input })).data.draftOrderCalculate;
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.calculatedDraftOrder.taxesIncluded, countryCode === "GB", countryCode ?? "no destination");
  }
  const visitor = await cartIn(w, null, [{ variant: w.shop.A, quantity: 1 }]);
  assert.equal(visitor.cart.currency, "GBP");
  const { checkout } = await startCheckout(w, visitor);
  assert.equal(checkout.marketId, w.us.uuid);
  assert.equal(checkout.currency, "USD");
});

test("a shop with only a draft market can still take home orders and refuses a disabled destination", async t => {
  const w = await orderWorld("regiondraft");
  t.after(() => w.done());
  const market = (await w.ok("POST", "/markets", {
    name: "Foreign", enabled: false, regions: [{ countryCode: "GB" }], currencySettings: { baseCurrency: "CAD" },
  }, 201)).market;
  await w.ok("POST", "/markets", {
    name: "Home draft", enabled: false, regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" },
  }, 201);
  const home = await call(w, change, { code: "CA" });
  assert.deepEqual(home.data.backupRegionUpdate.userErrors, []);
  assert.equal((await events(w)).length, 0);
  const lines = [{ variant: w.shop.A, quantity: 1 }];
  assert.equal((await startCheckout(w, await cartIn(w, "CA", lines))).checkout.currency, "CAD");
  const abroad = await cartIn(w, "GB", lines);
  const refused = await w.app.request(`/checkout/${abroad.credentials.token}?key=${abroad.credentials.key}`);
  assert.match(await refused.text(), /Choose a country served/);
  await w.ok("PATCH", `/markets/${market.uuid}`, { expectedVersion: market.version, enabled: true });
  assert.equal((await call(w, read)).data.backupRegion.code, "GB");
  const storefrontToken = "region-draft-test";
  await w.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(storefrontToken).digest("hex") }).where(eq(shops.orgId, w.shop.orgId));
  const storefront = await server(w.db, fakeDeps(new FakeStripe()));
  const response = await storefront.request("/api/2026-10/graphql.json", {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": storefrontToken },
    body: JSON.stringify({ query: "{ shop { shipsToCountries } localization { availableCountries { isoCode } } }" }),
  });
  const body = await response.json() as Json;
  assert.deepEqual(body.data.shop.shipsToCountries, ["GB"]);
  assert.deepEqual(body.data.localization.availableCountries, [{ isoCode: "GB" }]);
  const before = await w.ok("GET", "/backup-region", undefined);
  await w.ok("PUT", "/backup-region", { expectedVersion: before.version, countryCode: "GB" });
  await w.ok("POST", "/markets", { name: "Aardvark", regions: [{ countryCode: "IE" }], currencySettings: { baseCurrency: "CAD" } }, 201);
  assert.equal((await call(w, read)).data.backupRegion.code, "GB");
  await w.ok("PATCH", `/markets/${market.uuid}`, { expectedVersion: market.version + 1, enabled: false });
  assert.equal((await call(w, read)).data.backupRegion.code, "IE");
  assert.deepEqual((await events(w)).map(r => (r.payload as Json).code), ["GB", "IE"]);
});

test("an unserved country never consumes a single-use buy link before an eligible buyer opens it", async t => {
  const w = await orderWorld("regionlink");
  t.after(() => w.done());
  await w.ok("POST", "/markets", {
    name: "Britain", regions: [{ countryCode: "GB" }], currencySettings: { baseCurrency: "CAD" },
  }, 201);
  const link = await w.ok("POST", "/checkout-links", {
    title: "Regional", slug: "gb-only", maxUses: 1, lines: [{ variantLegacyId: w.shop.A.gid.split("/").at(-1), quantity: 1 }],
  }, 201);
  const buy = hydrogenRoutes(w.db, {
    orgId: w.shop.orgId, publicUrl: "http://archway.test", storefrontUrl: "http://store.test", checkoutOrigin: "http://archway.test",
  });
  const uses = async () => (await w.ok("GET", `/checkout-links/${link.id}`, undefined)).usesCount;
  for (const hint of ["", "?checkout[shipping_address][country]=US"]) {
    const result = await buy.request(`/buy/${link.slug}${hint}`);
    assert.equal(result.status, 302);
    assert.equal(result.headers.get("location"), "http://store.test");
    assert.equal(await uses(), 0);
  }
  const redeemed = await buy.request(`/buy/${link.slug}?checkout[shipping_address][country]=GB`);
  assert.match(redeemed.headers.get("location")!, /checkouts\/cn/);
  assert.equal(await uses(), 1);
});
