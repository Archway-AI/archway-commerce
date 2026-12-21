import assert from "node:assert/strict";
import { test } from "node:test";
import { contrast, parseTheme } from "../checkout/theme.ts";
import { adminRoutes } from "../admin/routes.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { applyProfile, readSnapshot } from "../store-profile/apply.ts";
import { exportProfile, parseStoreProfile, planProfile } from "../store-profile/profile.ts";
import { appApi } from "./api.ts";
import { shopifySource } from "./shopify-api.ts";
import { previewShopifyStoreProfile, readShopifyStoreProfile } from "./shopify-profile.ts";
import { shippingProfiles, shippingZones } from "./shopify-shipping.ts";
import type { Delivery } from "./shopify-shipping.ts";

const page = (nodes: unknown[], more = false) => ({ nodes, pageInfo: { hasNextPage: more, endCursor: more ? "second" : null } });
const price = { amount: "4.90", currencyCode: "CAD" };
const standard = {
  name: "Standard", active: true, rateProvider: { __typename: "DeliveryRateDefinition", price }, methodConditions: [],
};
const methods = [
  standard,
  { ...standard, name: "Tracked", methodConditions: [
    { field: "TOTAL_PRICE", operator: "GREATER_THAN_OR_EQUAL_TO", conditionCriteria: { __typename: "MoneyV2", ...price } },
  ] },
  { ...standard, name: "Small", methodConditions: [
    { field: "TOTAL_WEIGHT", operator: "LESS_THAN_OR_EQUAL_TO", conditionCriteria: { __typename: "Weight", unit: "KILOGRAMS", value: 1.5 } },
  ] },
  { ...standard, name: "Carrier", rateProvider: { __typename: "DeliveryParticipant" } },
  { ...standard, name: "Inexact", rateProvider: { ...standard.rateProvider, price: { ...price, amount: "4.901" } } },
];
const zone = { name: "Regional", countries: [{ code: { countryCode: "CA", restOfWorld: false }, provinces: [{ code: "ON" }] }] };
const results: Record<string, unknown> = {
  ProfileShop: { shop: { name: "Supply", currencyCode: "CAD", ianaTimezone: "America/Toronto",
    unitSystem: "METRIC_SYSTEM", weightUnit: "KILOGRAMS", taxesIncluded: false } },
  ProfileContact: { shop: { email: "owner@example.test", contactEmail: "help@example.test",
    shopAddress: { address1: "1 Example", address2: null, city: "Ottawa", countryCodeV2: "CA", provinceCode: "ON" } } },
  ProfileBrand: { shop: { brand: { slogan: "Every day", logo: { image: { url: "https://cdn.shopify.com/s/files/logo.png?v=3" } },
    squareLogo: { image: { url: "https://cdn.shopify.com.bad.example/secret?token=ignored" } },
    colors: { primary: [{ background: "#ffffee", foreground: "#ffffff" }], secondary: [{ background: "#123456" }] } } } },
  ProfilePolicies: { shop: { shopPolicies: [
    { type: "SHIPPING_POLICY", body: "<p>Ships weekly</p>", url: "https://bad.example/private" },
    { type: "SUBSCRIPTION_POLICY", body: "" },
    { type: "REFUND_POLICY", body: '<a href="https://bad.example/?secret=ignored">Refunds</a>' },
  ] } },
  ProfileMarkets: { markets: page([{ name: "Canada", handle: "ca", type: "REGION", status: "DRAFT",
    currencySettings: { baseCurrency: { currencyCode: "CAD" }, localCurrencies: true, roundingEnabled: false },
    conditions: { regionsCondition: { regions: page([{ code: "CA" }]) } } }]) },
  ProfileDelivery: { deliveryProfiles: page([{ default: true, profileLocationGroups: [{ locationGroupZones: page([
    { zone, methodDefinitions: page(methods) }, { zone: { ...zone, name: "Partial" }, methodDefinitions: page(methods, true) },
  ]) }] }]) },
  ProfileDefinitions: { metafieldDefinitions: page([{ namespace: "info", key: "color", type: { name: "color" }, value: "ignored" }]) },
  ProfileSegments: { segments: page([{ name: "Regulars", query: "ignored" }], true) },
  ProfileWebhooks: { webhookSubscriptions: page([{ topic: "ORDERS_CREATE", format: "JSON", uri: "https://bad.example/private" }]) },
};

function source(denied: string[] = [], delivery?: (cursor: string | undefined) => unknown) {
  return shopifySource("source.myshopify.com", "private-admin", { fetcher: async (url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const operation = query.match(/query (Profile\w+)/)?.[1];
    assert.ok(Object.hasOwn(results, operation), operation);
    assert.doesNotMatch(query, /billingAddress|\buri\b|endpoint|accessToken|callbackUrl/);
    const brand = operation === "ProfileBrand";
    assert.equal(url, `https://source.myshopify.com/${brand ? "" : "admin/"}api/2026-10/graphql.json`);
    assert.equal(new Headers(init?.headers).get("X-Shopify-Access-Token"), brand ? null : "private-admin");
    assert.equal(init?.redirect, "error");
    if (denied.includes(operation)) return Response.json({ errors: [{ message: "ignored", extensions: { code: "ACCESS_DENIED" } }] });
    if (operation === "ProfileSegments" && variables.cursor === "second") return Response.json({ data: { segments: page([{ name: "Repeat" }]) } });
    if (operation === "ProfileDelivery" && delivery) return Response.json({ data: delivery(variables.cursor ?? undefined) });
    return Response.json({ data: results[operation] });
  } });
}

test("the settings draft uses governed fields, preserves false, excludes provider secrets and identifies handoff work", async () => {
  const draft = await readShopifyStoreProfile(source());
  const { profile, review, checklist } = draft;
  assert.deepEqual(parseStoreProfile(JSON.parse(JSON.stringify(profile))), profile);
  assert.deepEqual(profile.shop?.address, { address1: "1 Example", city: "Ottawa", provinceCode: "ON", countryCode: "CA" });
  assert.equal(review.taxesIncluded, false);
  assert.equal(review.currencyCode, "CAD");
  assert.deepEqual(profile.policies, [{ type: "SHIPPING_POLICY", body: "<p>Ships weekly</p>" }]);
  assert.deepEqual(profile.markets, [{ handle: "ca", name: "Canada", enabled: false, baseCurrency: "CAD", regions: ["CA"], roundingEnabled: false }]);
  assert.equal(profile.shippingRates?.currencyCode, "CAD");
  const zones = profile.shippingRates!.zones;
  assert.equal(zones.length, 1);
  assert.deepEqual(zones[0].regions, ["CA-ON"]);
  assert.deepEqual(zones[0].rates.map((r) => [r.kind, r.amountMinor, r.minSubtotalMinor, r.maxWeightGrams]), [
    ["flat", "490", null, null], ["price", "490", "490", null], ["weight", "490", null, 1500],
  ]);
  assert.equal(profile.brand?.logoUrl, "https://cdn.shopify.com/s/files/logo.png");
  assert.equal(profile.brand?.slogan, "Every day");
  const theme = parseTheme(profile.checkoutTheme);
  assert.equal(theme.logoUrl, null);
  assert.equal(theme.accentColor, "#FFFFEE");
  assert.ok(contrast(theme.linkColor, theme.backgroundColor) >= 4.5);
  assert.deepEqual(review.segments, ["Regulars", "Repeat"]);
  assert.ok(review.definitions.some((item) => item.ownerType === "PRODUCT" && item.key === "color"));
  assert.deepEqual(review.webhooks, [{ topic: "ORDERS_CREATE", format: "JSON", reviewRequired: true }]);
  assert.doesNotMatch(JSON.stringify(draft), /ignored|bad.example|private/);
  assert.equal(checklist.length, 4);
  // A shop with only the general profile proposes no shipping profile.
  assert.deepEqual(review.shippingProfiles, []);
});

// A custom (product-specific) Shopify delivery profile, as the second page of deliveryProfiles (the query reads one profile a page).
const fragileProfile = {
  default: false, name: " Fragile ",
  profileItems: page([{ product: { handle: "mug" } }, { product: { handle: "vase" } }, { product: { handle: "mug" } }, { product: null }]),
  profileLocationGroups: [{ locationGroupZones: page([{ zone: { name: "Canada", countries: [{ code: { countryCode: "CA", restOfWorld: false }, provinces: [] }] }, methodDefinitions: page([
    { ...standard, name: "Careful", rateProvider: { __typename: "DeliveryRateDefinition", price: { amount: "12.00", currencyCode: "CAD" } } },
    { ...standard, name: "Carrier", rateProvider: { __typename: "DeliveryParticipant" } },
  ]) }]) }],
};
const pagedDelivery = (custom: unknown) => (cursor: string | undefined) => (cursor === "second"
  ? { deliveryProfiles: page([custom]) }
  : { deliveryProfiles: { ...(results.ProfileDelivery as { deliveryProfiles: object }).deliveryProfiles, pageInfo: { hasNextPage: true, endCursor: "second" } } });

test("a custom delivery profile is proposed for review as a shipping profile, with its products by handle and its zones", async () => {
  const draft = await readShopifyStoreProfile(source([], pagedDelivery(fragileProfile)));
  // The general profile's zones are mapped as before, and the custom profile is not skipped as "product-specific".
  assert.equal(draft.profile.shippingRates?.zones.length, 1);
  assert.ok(!draft.skipped.some((s) => s.includes("Product-specific")), JSON.stringify(draft.skipped));
  assert.deepEqual(draft.review.shippingProfiles, [{
    name: "Fragile", productHandles: ["mug", "vase"], currencyCode: "CAD", reviewRequired: true,
    zones: [{ name: "Canada", countries: ["CA"], regions: [], rates: [{ name: "Careful", active: true, amountMinor: "1200", kind: "flat", freeOverMinor: null, minSubtotalMinor: null, maxSubtotalMinor: null, minWeightGrams: null, maxWeightGrams: null }] }],
  }]);
  assert.ok(draft.skipped.includes("Carrier, currency or conditional shipping rates need review"));
});

test("a custom profile cut short, unnamed, multi-location or without a mappable zone is skipped for review, never half-mapped", () => {
  const general = (results.ProfileDelivery as { deliveryProfiles: { nodes: Delivery[] } }).deliveryProfiles.nodes[0];
  const custom = fragileProfile as unknown as Delivery;
  const run = (profiles: Delivery[]) => {
    const skipped = new Set<string>();
    const zones = shippingZones(profiles, "CAD", skipped, "mapped");
    return { zones: zones.map((z) => z.name), profiles: shippingProfiles(profiles, "CAD", skipped).map((p) => p.name), skipped: [...skipped] };
  };
  assert.deepEqual(run([general, custom]).profiles, ["Fragile"]);
  // The older reader ("review", the default) still skips every custom profile.
  const legacy = new Set<string>();
  shippingZones([general, custom], "CAD", legacy);
  assert.ok(legacy.has("Product-specific or multi-location shipping profiles need review"));
  for (const [label, broken, reason] of [
    ["more products than one page", { ...custom, profileItems: page([{ product: { handle: "mug" } }], true) }, "Product-specific or multi-location shipping profiles need review"],
    ["no name", { ...custom, name: "  " }, "Product-specific or multi-location shipping profiles need review"],
    ["no products read (an older query)", { ...custom, profileItems: undefined }, "Product-specific or multi-location shipping profiles need review"],
    ["two location groups", { ...custom, profileLocationGroups: [...custom.profileLocationGroups, ...custom.profileLocationGroups] }, "Product-specific or multi-location shipping profiles need review"],
    ["only carrier rates", { ...custom, profileLocationGroups: [{ locationGroupZones: page([{ ...custom.profileLocationGroups[0].locationGroupZones.nodes[0], methodDefinitions: page([{ ...standard, rateProvider: { __typename: "DeliveryParticipant" } }]) }]) }] }, "A product-specific shipping profile has no zone the preview can map"],
  ] as [string, Delivery, string][]) {
    const out = run([general, broken]);
    assert.deepEqual(out.profiles, [], label);
    assert.deepEqual(out.zones, ["Regional"], label);
    assert.ok(out.skipped.includes(reason), `${label}: ${JSON.stringify(out.skipped)}`);
  }
  const twice = run([general, custom, { ...custom }]);
  assert.deepEqual(twice.profiles, []);
  assert.ok(twice.skipped.includes("Duplicate shipping profile names need review"));
  // A third (and fourth) profile of the same name is a duplicate too, never mapped again once the first two cancelled out.
  for (const n of [3, 4]) {
    const many = run([general, ...Array.from({ length: n }, () => ({ ...custom }))]);
    assert.deepEqual(many.profiles, [], `${n} profiles named alike`);
    assert.ok(many.skipped.includes("Duplicate shipping profile names need review"));
  }
});

test("each optional scope can fail independently without turning an omitted field into a deletion", async () => {
  for (const operation of Object.keys(results).filter((name) => name !== "ProfileShop")) {
    const draft = await readShopifyStoreProfile(source([operation]));
    assert.equal(draft.profile.shop?.name, "Supply");
    assert.ok(draft.skipped.length, operation);
    assert.equal(draft.profile.policies?.length, operation === "ProfilePolicies" ? undefined : 1);
    assert.equal(draft.profile.brand?.slogan, operation === "ProfileBrand" ? undefined : "Every day");
    assert.equal(draft.review.webhooks.length, operation === "ProfileWebhooks" ? 0 : 1);
  }
  await assert.rejects(readShopifyStoreProfile(source(["ProfileShop"])), /refused permission/);
});

test("staff preview makes no writes, agent preview hides contact data, and governed apply converges", async () => {
  const t = await testDatabase("shopifyprofile");
  try {
    const { orgId } = await seedShop(t.db);
    const owner = testKey("profile-reviewer");
    await seedKey(t.db, orgId, owner);
    const staff = await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Shop staff" });
    const agent = await createKey(t.db, { orgId, kind: "agent", onBehalfOf: staff.id, display: "Reviewer" });
    let reads = 0;
    const app = adminRoutes(t.db, { shopifySettingsSource(domain, auth) {
      reads++;
      if (domain !== "source.myshopify.com") throw new Error(JSON.stringify(auth));
      return source();
    } });
    const request = { shopDomain: "source.myshopify.com", clientId: "fixture", clientSecret: "fixture-secret" };
    const path = "/import-jobs/store-profile";
    const api = appApi(app, orgId, owner);
    const before = await readSnapshot(api.call);
    const other = await seedShop(t.db);
    assert.equal((await appApi(app, other.orgId, owner).call("POST", path, request)).status, 401);
    assert.equal((await api.call("POST", path, { ...request, shopDomain: "example.org" })).status, 400);
    assert.equal(reads, 0);
    const failed = await api.call("POST", path, { ...request, shopDomain: "denied.myshopify.com" });
    assert.equal(failed.status, 502);
    assert.doesNotMatch(JSON.stringify(failed), /fixture-secret/);
    const preview = await api.call("POST", path, request);
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.doesNotMatch(JSON.stringify(preview.json), /fixture-secret/);
    const redacted = await appApi(app, orgId, agent.key).call("POST", path, request);
    assert.equal(redacted.status, 200, JSON.stringify(redacted.json));
    assert.equal(redacted.json.profile, undefined);
    assert.equal(redacted.json.review.webhooksRequiringReview, 1);
    assert.doesNotMatch(JSON.stringify(redacted.json), /example.test|Regulars|Ottawa|fixture-secret/);
    assert.deepEqual(await readSnapshot(api.call), before);
    const counts = await t.pool.query(`select
      (select count(*)::int from base.cm__gov_requests where org_id = $1) as actions,
      (select count(*)::int from base.cm__import_jobs where org_id = $1) as jobs`, [orgId]);
    assert.deepEqual(counts.rows[0], { actions: 0, jobs: 0 });

    const profile = parseStoreProfile(preview.json.profile);
    const first = planProfile(before, profile);
    assert.deepEqual(preview.json.plan.map((step: { path: string }) => step.path), first.map((step) => step.path));
    assert.equal(first[0].body.expectedVersion, before.shop.version);
    assert.throws(() => planProfile({ ...before, shop: { ...before.shop, currencyCode: "USD" } }, profile), /currency/);
    const foreign = { ...before, shop: { ...before.shop, currencyCode: "USD" } };
    const unsupported = await previewShopifyStoreProfile(source(), foreign);
    assert.equal(unsupported.profile.shippingRates, undefined);
    assert.equal(unsupported.profile.markets?.length, 0);
    assert.ok(unsupported.skipped.some((reason) => reason.includes("destination exchange rates")));
    const converted = await previewShopifyStoreProfile(source(), { ...foreign, exchangeRates: [{ quoteCurrency: "CAD", rate: "1.2" }] });
    assert.equal(converted.profile.markets?.length, 1);
    assert.equal(converted.profile.shippingRates, undefined);
    // A custom delivery profile priced in another currency than the destination's is dropped from the proposal, with a reason.
    const foreignCustom = await previewShopifyStoreProfile(source([], pagedDelivery(fragileProfile)), foreign);
    assert.deepEqual(foreignCustom.review.shippingProfiles, []);
    assert.ok(foreignCustom.skipped.includes("Shipping profile rate currency differs from the destination shop"));
    assert.equal((await previewShopifyStoreProfile(source([], pagedDelivery(fragileProfile)), before)).review.shippingProfiles.length, 1);
    const applied = await applyProfile(api.call, profile);
    assert.equal(applied.failed, null, JSON.stringify(applied.failed));
    assert.equal(applied.applied.length, first.length);
    const after = await readSnapshot(api.call);
    assert.equal(after.shop.address?.countryCode, "CA");
    assert.equal(after.shop.brand.slogan, "Every day");
    assert.equal(after.shipping.zones[0].rates.length, 3);
    assert.equal(after.markets[0].currencySettings.roundingEnabled, false);
    assert.deepEqual(planProfile(after, profile), []);
    assert.deepEqual(planProfile(after, parseStoreProfile(exportProfile(after))), []);
    assert.deepEqual(await applyProfile(api.call, profile), { applied: [], failed: null });
    assert.deepEqual((await api.call("POST", path, request)).json.plan, []);
    assert.equal((await api.call("PATCH", "/shop", { ...first[0].body, name: "Stale" })).status, 409);
    assert.deepEqual(await readSnapshot(api.call), after);
  } finally {
    await t.drop();
  }
});
