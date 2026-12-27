// loadPricingInputs reads the shop's own pricing settings (its row, shipping zones and rates, automatic discounts, discount functions) in one
// statement instead of five. Its answer must be the one the loader as it was gives (load-reference.ts), value for value and type for type: a
// bigint above 2^53, a numeric's scale, a char's padding, a timestamp's microseconds, the bytes of a function, and the order of every list.
// The engine's quote over both answers must match too.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { marketWorld } from "../markets/test-support.ts";
import type { MarketWorld } from "../markets/test-support.ts";
import { loadPricingInputs } from "./load.ts";
import { legacyLoadPricingInputs } from "./load-reference.ts";

type Cart = Parameters<typeof loadPricingInputs>[2];

describe("loadPricingInputs: one statement, the same answer", () => {
  let w: MarketWorld;
  let orgId: string;
  let emptyOrgId: string;
  const customerId = randomUUID();
  const sessionId = randomUUID();
  const giftKeys: string[] = [];
  const unknownKey = randomUUIDv7();
  const statements: string[] = [];
  let counting = false;
  const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;

  before(async () => {
    w = await marketWorld("pricingload");
    orgId = w.shop.orgId;
    emptyOrgId = (await seedShop(w.db)).orgId;
    const q = (text: string, values: unknown[] = []) => w.t.pool.query(text, values);
    await q("update base.cm__shops set myshopify_domain = 'pricingload.myshopify.com' where org_id = $1", [orgId]);
    const zone = randomUUIDv7();
    const idle = randomUUIDv7();
    await q(`insert into base.cm__shipping_zones (org_id, id, name, position, countries, regions, active) values
      ($1, $2, 'North America', 2, '{CA,US,GB}', '{ON,"New York"}', true), ($1, $3, 'Closed', 1, '{FR}', '{}', false)`, [orgId, zone, idle]);
    await q(`insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor, min_weight_grams, max_weight_grams, min_subtotal_minor, max_subtotal_minor, free_over_minor, position, active) values
      ($1, $2, $3, 'Freight', 'flat', 9007199254740993, null, null, null, null, null, 0, true),
      ($1, $4, $3, 'Heavy', 'weight', 1250, 500, 20000, 0, 900719925474099300, 7500, 1, true),
      ($1, $5, null, 'Pick up', 'pickup', 0, null, null, null, null, null, 0, true),
      ($1, $6, $3, 'Old', 'flat', 100, null, null, null, null, null, 9, false),
      ($1, $7, $8, 'Closed zone', 'flat', 100, null, null, null, null, null, 0, true)`,
    [orgId, randomUUIDv7(), zone, randomUUIDv7(), randomUUIDv7(), randomUUIDv7(), randomUUIDv7(), idle]);
    const auto = (title: string, cols: Record<string, unknown>) => {
      const all: Record<string, unknown> = { org_id: orgId, id: randomUUIDv7(), title, method: "automatic", kind: "percentage", percent_off: "12.50", ...cols };
      const names = Object.keys(all);
      return q(`insert into base.cm__discount_codes (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(all));
    };
    await auto("Twelve and a half", { class: "order" });
    await auto("Fixed until 2099", {
      kind: "fixed_amount", percent_off: null, amount_off_minor: "9007199254740995", currency: "USD", class: "product", starts_at: "2026-01-02 03:04:05.123456+00",
      ends_at: "2099-01-01 00:00:00.654321+00", product_ids: [randomUUIDv7(), randomUUIDv7()], combines_with_order: false, min_subtotal_minor: "1999", min_quantity: 2,
    });
    await auto("Ended", { starts_at: "2019-01-01 00:00:00+00", ends_at: "2020-01-01 00:00:00+00" });
    await auto("Switched off", { active: false });
    await auto("Free shipping", { kind: "free_shipping", percent_off: null, class: "shipping", countries: ["CA"], max_shipping_minor: "1500" });
    await q("insert into base.cm__discount_codes (org_id, id, code, kind, percent_off) values ($1, $2, 'CODEONLY', 'percentage', '5.00')", [orgId, randomUUIDv7()]);
    const fn = (handle: string, enabled: boolean, createdAt: string, configuration: string | null, id: string = randomUUIDv7()) => {
      const wasm = randomBytes(2048);
      return q(`insert into base.cm__functions (org_id, id, handle, title, api_type, api_version, target, input_query, wasm_bytes, wasm_sha256, wasm_size_bytes, discount_classes, combines_with_order, configuration, enabled, created_at)
        values ($1, $2, $3, $3, 'discounts', '2025-07', 'cart.lines.discounts.generate.run', 'query { cart { cost { subtotalAmount { amount } } } }', $4, $5, 2048, '{PRODUCT,ORDER}', true, $6, $7, $8)`,
      [orgId, id, handle, wasm, createHash("sha256").update(wasm).digest("hex"), configuration, enabled, createdAt]);
    };
    // Insert the tied rows in descending ID order so the query must break the tie by ID.
    await fn("tie-a", true, "2026-03-01 00:00:00.000002+00", "{}", "019c0000-0000-7000-8000-000000000002");
    await fn("first", true, "2026-03-01 00:00:00.000001+00", `{"n": 12345678901234567890, "nested": {"list": [1, "two", null]}}`);
    await fn("second", true, "2026-03-01 00:00:00.000002+00", null, "019c0000-0000-7000-8000-000000000001");
    await fn("off", false, "2026-01-01 00:00:00+00", null);
    await q("update base.cm__shops set iana_timezone = 'America/Toronto' where org_id = $1", [orgId]);
    await q("insert into base.cm__customers (org_id, id, legacy_id, email, tax_exempt, tags) values ($1, $2, 7001, 'exempt@example.com', true, '{vip,\"b c\"}')", [orgId, customerId]);
    await q(`insert into base.cm__customer_tokens (org_id, id, session_id, customer_id, client_id, access_sha256, refresh_sha256, access_expires_at, refresh_expires_at)
      values ($1, $2, $3, $4, 'test', $5, $6, now() + interval '1 hour', now() + interval '1 day')`, [orgId, randomUUID(), sessionId, customerId, randomUUID(), randomUUID()]);
    for (const [minor, currency, code] of [[2500, "USD", "LOAD-CARD-0001"], [700, "CAD", "LOAD-CARD-0002"]] as const) {
      const { card } = await withTx(w.db, (tx) => issueGiftCard(tx, orgId, { initialMinor: minor, currency, codeSha256: codeHash(code.replace(/-/g, "")), lastCharacters: code.slice(-4), expiresAt: null, note: null }, "test", randomUUIDv7()));
      giftKeys.push(card.applicationKey);
    }
    (pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...a: unknown[]) {
      if (counting) statements.push(typeof a[0] === "string" ? a[0] : (a[0] as { text?: string })?.text ?? "?");
      return original.apply(this, a);
    };
  });
  after(async () => {
    (pg.Client.prototype as unknown as { query: unknown }).query = original;
    await w.t.drop();
  });

  const anonymous: Cart = { buyerEmail: null, buyerCountry: null, deliveryAddress: null };
  const cases = (): [string, string, Cart][] => [
    ["an anonymous cart", orgId, anonymous],
    ["a shop with no zones, rates, automatic discounts or functions", emptyOrgId, anonymous],
    ["a Canadian cart in the CAD market with two gift cards and an unknown one", orgId, {
      buyerEmail: "ada@example.com", buyerCountry: "CA", deliveryAddress: { countryCode: "ca", provinceCode: "ON", zip: "M5V 2T6" }, currency: "CAD",
      giftCardKeys: [...giftKeys, unknownKey], marketId: w.ca.uuid,
    }],
    ["a cart in the GB market, prices with tax", orgId, { buyerEmail: null, buyerCountry: "GB", deliveryAddress: null, currency: "GBP", marketId: w.gb.uuid }],
    ["a cart in the primary market", orgId, { buyerEmail: null, buyerCountry: "US", deliveryAddress: { countryCode: "US", provinceCode: "NY", zip: "10001" }, currency: "USD", marketId: w.us.uuid }],
    ["a cart naming a market that does not exist", orgId, { ...anonymous, marketId: randomUUIDv7() }],
    ["a signed-in tax-exempt buyer", orgId, { buyerEmail: "exempt@example.com", verifiedCustomerId: customerId, verifiedSessionId: sessionId, buyerCountry: "CA", deliveryAddress: null }],
    ["a signed-in buyer whose session is unknown", orgId, { buyerEmail: "exempt@example.com", verifiedCustomerId: customerId, verifiedSessionId: randomUUID(), buyerCountry: "CA", deliveryAddress: null }],
  ];
  const at = new Date("2026-12-15T12:00:00.000Z");

  for (const taxMode of ["none", "stripe_tax"] as const) {
    test(`every case gives the old answer, in a ${taxMode} shop, alone and in a transaction`, async () => {
      await w.t.pool.query("update base.cm__shops set tax_mode = $2 where org_id = $1", [orgId, taxMode]);
      for (const [name, org, cart] of cases()) {
        const variantIds = [w.shop.A.id, w.shop.B.id];
        // Bare statements bind the org in scope, as a request's do (a restricted login sees nothing otherwise).
        const old = await withOrg(org, () => legacyLoadPricingInputs(w.db, org, cart, at, variantIds));
        // The domain used to validate transformed images is additional to the reference loader.
        const expected = { ...old, shopDomain: org === orgId ? "pricingload.myshopify.com" : null };
        assert.deepStrictEqual(await withOrg(org, () => loadPricingInputs(w.db, org, cart, at, variantIds)), expected, name);
        assert.deepStrictEqual(await withTx(w.db, (tx) => loadPricingInputs(tx, org, cart, at, variantIds), { orgId: org }), expected, `${name}, in a transaction`);
      }
    });
  }

  test("the fixtures reach every kind of value the batch carries", async () => {
    const inputs = await withOrg(orgId, () => loadPricingInputs(w.db, orgId, cases()[2][2], at));
    const { zones = [], pickup = [] } = inputs.shipping;
    const freight = zones[0].rates.find((r) => r.name === "Freight")!;
    assert.equal(freight.amountMinor, 9007199254740993n);
    assert.deepEqual(zones.map((z) => z.name), ["North America"]);
    assert.deepEqual(pickup.map((r) => r.name), ["Pick up"]);
    assert.deepEqual(inputs.automatic.map((d) => d.title).sort(), ["Fixed until 2099", "Free shipping", "Twelve and a half"]);
    assert.equal(inputs.automatic.find((d) => d.title === "Twelve and a half")!.basisPoints, 1250);
    assert.equal(inputs.automatic.find((d) => d.title === "Fixed until 2099")!.amountMinor, 9007199254740995n);
    assert.deepEqual(inputs.functions.map((f) => f.handle), ["first", "second", "tie-a"]);
    assert.ok(Buffer.isBuffer(inputs.functions[0].wasmBytes) && inputs.functions[0].wasmBytes.length === 2048);
    assert.deepEqual(inputs.functions[0].configuration, { n: 12345678901234567890, nested: { list: [1, "two", null] } });
    assert.equal(inputs.giftCards.length, 1, "the USD card does not pay a CAD cart");
    assert.deepEqual([...inputs.revokedGiftCardKeys], [unknownKey]);
    assert.ok(inputs.presentment && inputs.presentment.currency === "CAD");
    assert.equal(inputs.shopTimeZone, "America/Toronto");
  });

  test("a shop that does not exist fails as before", async () => {
    const missing = randomUUIDv7();
    await assert.rejects(withOrg(missing, () => legacyLoadPricingInputs(w.db, missing, anonymous)), { message: `Shop ${missing} does not exist` });
    await assert.rejects(withOrg(missing, () => loadPricingInputs(w.db, missing, anonymous)), { message: `Shop ${missing} does not exist` });
  });

  test("the shop's five pricing reads are one statement", async () => {
    const count = async (load: typeof loadPricingInputs) => {
      statements.length = 0;
      counting = true;
      try { await withTx(w.db, (tx) => load(tx, orgId, anonymous, at), { orgId }); } finally { counting = false; }
      return statements.length;
    };
    const old = await count(legacyLoadPricingInputs);
    const now = await count(loadPricingInputs);
    // BEGIN, the transaction's settings, the reads, COMMIT. The old loader read the shop, zones, rates, automatic discounts and functions one by one.
    assert.equal(old - now, 4, `old ${old}, new ${now}`);
  });
});
