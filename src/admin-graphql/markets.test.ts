import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, marketCountries } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { cartIn, marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { ADMIN_TOKEN, type Json } from "../orders/test-support.ts";

const fields = `id createdAt name handle status type
  conditions { conditionTypes regionsCondition { applicationLevel regions(first: 50) {
    nodes { id name ... on MarketRegionCountry { code } } pageInfo { hasNextPage }
  } } }
  currencySettings { baseCurrency { createdAt enabled currencyCode manualRate rateUpdatedAt } localCurrencies roundingEnabled }
  priceInclusions { inclusiveTaxPricingStrategy }`;
const errors = "userErrors { field code message }";
const create = `mutation($input:MarketCreateInput!) { result:marketCreate(input:$input) { market { ${fields} } ${errors} } }`;
const update = `mutation($id:ID!,$input:MarketUpdateInput!) { result:marketUpdate(id:$id,input:$input) { market { ${fields} } ${errors} } }`;
const remove = `mutation($id:ID!) { result:marketDelete(id:$id) { deletedId ${errors} } }`;
const read = `query($id:ID!) { result:market(id:$id) { ${fields} } }`;
const resolved = `query($code:CountryCode!) { result:marketsResolvedValues(buyerSignal:{countryCode:$code}) {
  currencyCode priceInclusivity { taxesIncluded }
} }`;
const page = `query($after:String,$sort:MarketsSortKeys,$query:String) {
  result:markets(first:1,after:$after,type:REGION,sortKey:$sort,query:$query) {
    nodes { ${fields} } pageInfo { hasNextPage endCursor }
  }
}`;
const countries = (...codes: string[]) => ({ regionsCondition: { regions: codes.map(countryCode => ({ countryCode })) } });

describe("Admin regional markets", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("graphql_markets"); });
  after(async () => { await w.done(); });

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key: string = crypto.randomUUID()) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    return { result: body.data?.result, errors: body.errors, request: res.headers.get("x-governance-request") };
  }

  async function ok(query: string, variables: Json, key?: string) {
    const answer = await call(query, variables, ADMIN_TOKEN, key);
    assert.equal(answer.errors, undefined, JSON.stringify(answer.errors));
    assert.deepEqual(answer.result?.userErrors ?? [], []);
    return answer.result;
  }

  const tokenWith = (scope: string) => withTx(w.db, async tx => {
    const app = await createApp(tx, w.shop.orgId, { title: `Market ${scope}`, kind: "custom", scopes: [scope] }, "test");
    return (await installApp(tx, w.shop.orgId, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
  });

  test("pages native markets by name and resolves both kinds of node in the requesting shop", async () => {
    const query = "status:active market_condition_types:REGION (name:can* OR name:kingdom)";
    for (const sort of ["NAME", "MARKET_TYPE", "ID", "STATUS", "UPDATED_AT"]) {
      const first = await ok(page, { query, sort });
      const second = await ok(page, { query, sort, after: first.pageInfo.endCursor });
      assert.equal(first.pageInfo.hasNextPage, true);
      assert.equal(second.pageInfo.hasNextPage, false);
      assert.deepEqual(new Set([first.nodes[0].id, second.nodes[0].id]), new Set([w.ca.id, w.gb.id]));
      if (sort === "NAME") assert.equal(first.nodes[0].id, w.ca.id);
    }
    const reader = await tokenWith("read_markets");
    const ca = (await call(read, { id: w.ca.id }, reader)).result;
    assert.equal(ca.currencySettings.roundingEnabled, true);
    const region = ca.conditions.regionsCondition.regions.nodes[0];
    assert.equal(region.code, "CA");
    const nodes = "query($ids:[ID!]!) { result:nodes(ids:$ids) { id ... on MarketRegionCountry { code } } }";
    const ids = [w.ca.id, region.id];
    assert.deepEqual((await call(nodes, { ids }, reader)).result, [{ id: w.ca.id }, { id: region.id, code: "CA" }]);
    assert.equal((await ok(read, { id: region.id })), null);
    const other = await seedShop(w.db);
    const otherKey = testKey("market-elsewhere");
    await seedKey(w.db, other.orgId, otherKey);
    assert.deepEqual((await call(nodes, { ids }, otherKey)).result, [null, null]);
    assert.equal((await call(remove, { id: w.ca.id }, otherKey)).result.userErrors[0].code, "MARKET_NOT_FOUND");
  });

  test("activating a draft with a manual rate changes both resolved values and cart pricing", async () => {
    const draft = await ok(create, { input: {
      name: "Euro", conditions: countries("FR", "IT"),
      currencySettings: { baseCurrency: "EUR", baseCurrencyManualRate: "0.85", localCurrencies: false },
      priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" },
    } });
    const { id, status, currencySettings } = draft.market;
    assert.equal(status, "DRAFT");
    assert.equal(currencySettings.baseCurrency.createdAt, draft.market.createdAt);
    assert.equal(currencySettings.baseCurrency.enabled, false);
    assert.equal(currencySettings.baseCurrency.manualRate, "0.85");
    assert.ok(currencySettings.baseCurrency.rateUpdatedAt);
    assert.equal((await ok(resolved, { code: "FR" })).currencyCode, "USD");
    const active = await ok(update, { id, input: {
      status: "ACTIVE", conditions: { conditionsToAdd: countries("DE"), conditionsToDelete: countries("IT") },
    } });
    assert.equal(active.market.currencySettings.baseCurrency.enabled, true);
    assert.deepEqual(active.market.conditions.regionsCondition.regions.nodes.map((r: Json) => r.code), ["DE", "FR"]);
    assert.deepEqual(await ok(resolved, { code: "DE" }), { currencyCode: "EUR", priceInclusivity: { taxesIncluded: true } });
    assert.equal((await ok(resolved, { code: "IT" })).currencyCode, "USD");
    const cart = await cartIn(w, "DE", [{ variant: w.shop.A, quantity: 1 }]);
    assert.equal(cart.pricing.subtotalMinor, 1700n);
    assert.equal(cart.cart.currency, "EUR");
    assert.equal((await call(remove, { id })).result.userErrors[0].code, "INVALID");
    await ok(update, { id, input: { status: "DRAFT" } });
    assert.equal((await ok(resolved, { code: "DE" })).currencyCode, "USD");
  });

  test("a draft cannot change a rate used by another market, even on delayed approval", async () => {
    const currencySettings = { baseCurrency: "CHF", baseCurrencyManualRate: "0.90" };
    const settings = (rate: string) => ({ currencySettings: { ...currencySettings, baseCurrencyManualRate: rate } });
    const live = await ok(create, { input: { name: "Switzerland", status: "ACTIVE", conditions: countries("CH"), currencySettings } });
    const writer = await tokenWith("write_markets");
    const delayed = await call(update, { id: live.market.id, input: settings("0.91") }, writer);
    assert.equal(delayed.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(delayed.request);
    const before = (await w.events("exchange_rates/update")).length;
    const input = { name: "Liechtenstein", conditions: countries("LI") };
    const conflict = (await call(create, { input: { ...input, ...settings("0.80") } })).result;
    assert.equal(conflict.market, null);
    assert.deepEqual(conflict.userErrors[0].field, ["input", "currencySettings", "baseCurrencyManualRate"]);
    const shared = await ok(create, { input: { ...input, ...settings("0.9000") } });
    const id = shared.market.id;
    assert.equal(shared.market.currencySettings.baseCurrency.manualRate, "0.9");
    await ok(update, { id, input: settings("0.90") });
    assert.equal((await call(update, { id, input: settings("0.82") })).result.userErrors[0].code, "INVALID");
    await w.ok("POST", `/approvals/${delayed.request}/approve`, {});
    const [request] = await w.db.select().from(govRequests).where(eq(govRequests.id, delayed.request));
    assert.equal(request.status, "failed");
    assert.equal((await w.events("exchange_rates/update")).length, before);
    const cart = () => cartIn(w, "CH", [{ variant: w.shop.A, quantity: 1 }]);
    assert.equal((await cart()).pricing.subtotalMinor, 1800n);
    await w.ok("PUT", "/exchange-rates", { quoteCurrency: "CHF", rate: "0.95", source: "manual" });
    assert.equal((await cart()).pricing.subtotalMinor, 1900n);
    assert.equal((await ok(read, { id })).currencySettings.baseCurrency.manualRate, "0.95");
  });

  test("concurrent markets cannot introduce conflicting rates for one currency", async () => {
    const before = (await w.events("exchange_rates/update")).length;
    const answers = await Promise.all(["DK", "GL"].map((country, i) => call(create, { input: {
      name: country, conditions: countries(country), currencySettings: { baseCurrency: "DKK", baseCurrencyManualRate: i ? "7.0" : "6.9" },
    } })));
    assert.equal(answers.filter(r => r.result.market).length, 1);
    assert.equal(answers.filter(r => r.result.userErrors[0]?.code === "INVALID").length, 1);
    assert.equal((await w.events("exchange_rates/update")).length, before + 1);
  });

  test("saving the rounding switch preserves whole-unit and .95 price points", async () => {
    const id = w.gb.id;
    const quote = async () => (await cartIn(w, "GB", [{ variant: w.shop.A, quantity: 1 }])).pricing.subtotalMinor;
    for (const rounding of ["WHOLE_UNIT", "ENDS_95"]) {
      const current = (await w.ok("GET", `/markets/${w.gb.uuid}`, undefined)).market;
      if (current.rounding !== rounding) await w.ok("PATCH", `/markets/${w.gb.uuid}`, { expectedVersion: current.version, rounding });
      const before = await quote();
      const { roundingEnabled } = (await ok(read, { id })).currencySettings;
      assert.equal(roundingEnabled, true);
      await ok(update, { id, input: { currencySettings: { roundingEnabled } } });
      assert.equal(await quote(), before);
    }
    await ok(update, { id, input: { currencySettings: { roundingEnabled: false } } });
    assert.equal(await quote(), 1580n);
  });

  test("a replay after deletion preserves the region snapshot and emits each event only once", async () => {
    const key = crypto.randomUUID();
    const input = {
      name: "Nordics", conditions: countries("SE", "NO"),
      currencySettings: { baseCurrency: "SEK", baseCurrencyManualRate: "10.89" },
    };
    const made = await ok(create, { input }, key);
    const id = made.market.id;
    const changed = await call(create, { input: { ...input, name: "Different" } }, ADMIN_TOKEN, key);
    assert.equal(changed.result.userErrors[0].code, "INVALID");
    const changeKey = crypto.randomUUID();
    const change = { id, input: {
      conditions: { conditionsToDelete: countries("NO") }, currencySettings: { baseCurrencyManualRate: "10.91" },
    } };
    const updated = await ok(update, change, changeKey);
    assert.equal(updated.market.currencySettings.baseCurrency.manualRate, "10.91");
    assert.equal(updated.market.createdAt, made.market.createdAt);
    assert.deepEqual(await ok(read, { id }), updated.market);
    assert.deepEqual(await ok(create, { input }, key), made);
    const deleteKey = crypto.randomUUID();
    const deleted = await ok(remove, { id }, deleteKey);
    assert.equal(deleted.deletedId, id);
    assert.equal(await ok(read, { id }), null);
    assert.deepEqual(await ok(remove, { id }, deleteKey), deleted);
    assert.deepEqual(await ok(update, change, changeKey), updated);
    assert.deepEqual(await ok(create, { input }, key), made);
    for (const topic of ["markets/create", "markets/update", "markets/delete"]) {
      assert.equal((await w.events(topic)).filter(e => e.admin_graphql_api_id === id).length, 1);
    }
  });

  test("unsupported coverage, missing rates and primary market changes fail closed", async () => {
    for (const [input, code] of [
      [{ currencySettings: { localCurrencies: true } }, "MULTIPLE_CURRENCIES_NOT_SUPPORTED"],
      [{ currencySettings: { baseCurrency: "AUD" } }, "UNSUPPORTED_CURRENCY"],
      [{ conditions: { regionsCondition: { applicationLevel: "ALL" } } }, "WILDCARD_NOT_SUPPORTED"],
      [{ conditions: countries("GB") }, "TAKEN"],
    ] as const) {
      const result = await call(create, { input: { name: "Invalid", ...input } });
      assert.equal(result.result.userErrors[0].code, code);
    }
    assert.equal((await call(update, { id: w.us.id, input: { status: "DRAFT" } })).result.userErrors[0].code, "CANNOT_DISABLE_PRIMARY_MARKET");
    assert.equal((await call(remove, { id: w.us.id })).result.userErrors[0].code, "CANNOT_DELETE_PRIMARY_MARKET");
    for (const extra of [{ catalogs: [] }, { conditions: { regionsCondition: { regions: [{ countryCode: "US", subdivision: "NY" }] } } }]) {
      const res = await call(create, { input: { name: "Unsupported", ...extra } });
      assert.ok(res.errors?.length);
      assert.equal(res.request, null);
    }
  });

  test("app scopes control access and delayed approval cannot overwrite a later edit", async () => {
    const id = w.ca.id;
    const outsider = await tokenWith("read_products");
    for (const document of [read, page, resolved]) {
      const res = await call(document, { id, code: "CA" }, outsider);
      assert.equal(res.errors?.[0].extensions.code, "ACCESS_DENIED");
    }
    const reader = await tokenWith("read_markets");
    for (const document of [create, update, remove]) {
      const res = await call(document, { id, input: { name: "App" } }, reader);
      assert.equal(res.errors?.[0].extensions.code, "ACCESS_DENIED");
    }
    const writer = await tokenWith("write_markets");
    const pending = await call(update, { id, input: { name: "Pending" } }, writer);
    assert.equal(pending.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(pending.request);
    await ok(update, { id, input: { name: "Canada retail" } });
    await w.ok("POST", `/approvals/${pending.request}/approve`, {});
    const [request] = await w.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(request.status, "failed");
    assert.equal((await ok(read, { id })).name, "Canada retail");

    const key = crypto.randomUUID();
    const args = { id, input: { name: "Canada approved" } };
    const next = await call(update, args, writer, key);
    assert.equal(next.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal((await ok(read, { id })).name, "Canada retail");
    await w.ok("POST", `/approvals/${next.request}/approve`, {});
    const approved = await call(update, args, writer, key);
    assert.deepEqual(approved.result.userErrors, []);
    assert.equal(approved.result.market.name, "Canada approved");
    assert.equal(approved.request, next.request);
    assert.deepEqual(approved.result.market, await ok(read, { id }));
  });

  test("a concurrent country claim rolls back the losing edit and preserves its original region", async () => {
    const before = (await w.events("markets/update")).length;
    let pending!: ReturnType<typeof call>;
    await withTx(w.db, async tx => {
      await tx.insert(marketCountries).values({ orgId: w.shop.orgId, marketId: w.ca.uuid, country: "AU" });
      pending = call(update, { id: w.gb.id, input: {
        name: "Changed", conditions: { conditionsToAdd: countries("AU"), conditionsToDelete: countries("GB") },
      } });
      const deadline = Date.now() + 3000;
      while (!(await tx.execute(sql`select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`)).rowCount) {
        assert.ok(Date.now() < deadline, "the second market did not wait for the first country claim");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    });
    assert.deepEqual((await pending).result.userErrors.map((e: Json) => e.code), ["TAKEN"]);
    const gb = await ok(read, { id: w.gb.id });
    assert.equal(gb.name, w.gb.name);
    assert.equal(gb.conditions.regionsCondition.regions.nodes[0].code, "GB");
    assert.equal((await w.events("markets/update")).length, before);
  });

  test("market metafields enforce ownership, compare digests and separate market read and write grants", async () => {
    const { market } = await ok(create, { input: { name: "Atlantic", conditions: countries("IS") } });
    const key = { ownerId: market.id, namespace: "custom", key: "pickup_note" };
    const input = { ...key, type: "single_line_text_field", value: "At the dock" };
    const define = `mutation { result: metafieldDefinitionCreate(definition:{
      ownerType: MARKET name:"Pickup note" namespace:"custom" key:"pickup_note" type:"single_line_text_field"
    }) { createdDefinition { id ownerType } ${errors} } }`;
    const set = `mutation($items:[MetafieldsSetInput!]!) { result: metafieldsSet(metafields:$items) {
      metafields { id ownerType compareDigest value } ${errors}
    } }`;
    const erase = `mutation($items:[MetafieldIdentifierInput!]!) { result: metafieldsDelete(metafields:$items) {
      deletedMetafields { ownerId key } userErrors { field message }
    } }`;
    const reader = await tokenWith("write_market_metafields");
    for (const [query, variables] of [[define, {}], [set, { items: [input] }], [erase, { items: [key] }]] as const) {
      const blocked = await call(query, variables, reader);
      assert.equal(blocked.errors?.[0]?.extensions.code, "ACCESS_DENIED", JSON.stringify(blocked));
      assert.equal(blocked.request, null);
    }
    const def = (await ok(define, {})).createdDefinition;
    assert.equal(def.ownerType, "MARKET");
    const [field] = (await ok(set, { items: [{ ...input, compareDigest: null }] })).metafields;
    assert.equal(field.ownerType, "MARKET");
    const byId = `query($id:ID!) { result:node(id:$id) { ... on Metafield { value definition { id } } } }`;
    const direct = await call(byId, { id: field.id }, reader);
    assert.equal(direct.errors, undefined);
    assert.deepEqual(direct.result, { value: input.value, definition: { id: def.id } });
    const owner = await call(`query($id:ID!) { result:node(id:$id) { ... on Metafield { owner { ... on Market { name } } } } }`, { id: field.id }, reader);
    assert.equal(owner.errors?.[0]?.extensions.code, "ACCESS_DENIED");
    const stale = await call(set, { items: [{ ...input, value: "Changed", compareDigest: null }] });
    assert.ok(stale.result.userErrors.length);
    const nested = await ok(`query($id:ID!) { result:market(id:$id) {
      metafield(namespace:"custom",key:"pickup_note") { value owner { ... on Market { id } } }
      metafields(first:1,keys:["custom.pickup_note"]) { nodes { id compareDigest } }
    } }`, { id: market.id });
    assert.deepEqual(nested.metafield, { value: input.value, owner: { id: market.id } });
    assert.deepEqual(nested.metafields.nodes, [{ id: field.id, compareDigest: field.compareDigest }]);
    await ok(set, { items: [{ ...input, compareDigest: field.compareDigest, value: "Pier 2" }] });
    const removed = await ok(erase, { items: [key] });
    assert.deepEqual(removed.deletedMetafields, [{ ownerId: market.id, key: key.key }]);
    assert.equal(await ok(byId, { id: field.id }), null);

    const reserved = await call(set, { items: [{ ...input, namespace: "app--123" }] });
    assert.ok(reserved.result.userErrors.length);
    const writer = await tokenWith("write_markets");
    await w.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2) on conflict (org_id) do update set rules = excluded.rules",
      [w.shop.orgId, { "cm.metafield.set": { level: 1 } }]);
    const pending = await call(set, { items: [input] }, writer);
    assert.equal(pending.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(pending.request);
    const orgId = w.shop.orgId;
    await w.db.execute(sql`update base.cm__metafield_definitions
      set app_id = (select id from base.cm__apps where org_id = ${orgId} limit 1)
      where org_id = ${orgId} and owner_type = 'MARKET' and key = ${key.key}`);
    await w.ok("POST", `/approvals/${pending.request}/approve`, {});
    const [receipt] = await w.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(receipt.status, "failed");
    const owned = await call(set, { items: [input] });
    assert.ok(owned.result.userErrors.length);
    const [second] = (await ok(set, { items: [{ ...input, key: "other_note" }] })).metafields;
    await ok(remove, { id: market.id });
    assert.equal(await ok(byId, { id: second.id }), null);
    const rows = await w.db.execute(sql`select count(*)::int as count from base.cm__metafields
      where org_id = ${w.shop.orgId} and owner_type = 'MARKET'`);
    assert.equal(rows.rows[0].count, 0);
  });
});
