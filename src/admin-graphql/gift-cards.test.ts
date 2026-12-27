import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { giftCardLedger, giftCards, govRequests } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const fields = `id lastCharacters maskedCode note expiresOn enabled deactivatedAt isRedeemable
  crossCurrencyRedemptionStrategy initialValue { amount currencyCode } balance { amount currencyCode }`;
const read = `query ($id: ID!) {
  giftCard(id: $id) { ${fields} }
  node(id: $id) { ... on GiftCard { ${fields} } }
}`;
const edit = `mutation ($id: ID!, $input: GiftCardUpdateInput!) {
  result: giftCardUpdate(id: $id, input: $input) { giftCard { ${fields} } userErrors { field message } }
}`;
const deactivate = `mutation ($id: ID!) {
  result: giftCardDeactivate(id: $id) { giftCard { ${fields} } userErrors { field message code } }
}`;

describe("Admin GraphQL gift cards", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlgift", { adminBucketSize: 10000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  // Synthetic rows have no issued code. Exercise the metadata operations without issuing, spending or crediting a card.
  const seed = async (number: number, balanceMinor = 5000n, currency = "CAD") => {
    await w.t.db.insert(giftCards).values({
      orgId: w.shop.orgId, id: randomUUID(), legacyId: BigInt(number), codeSha256: randomBytes(32).toString("hex"),
      lastCharacters: String(number), currency, initialMinor: 5000n, balanceMinor, issuedBy: "fixture",
    });
    return `gid://shopify/GiftCard/${number}`;
  };
  const post = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  };
  const gql = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };

  test("masked identity, inclusive expiry, deactivation and retry preserve value and ledger", async () => {
    const id = await seed(4011, 1234n);
    const before = await gql(read, { id });
    assert.deepEqual(before.giftCard, before.node);
    assert.equal(before.giftCard.maskedCode, "•••• •••• •••• 4011");
    assert.equal(before.giftCard.isRedeemable, true);
    assert.deepEqual(before.giftCard.balance, { amount: "12.34", currencyCode: "CAD" });
    assert.equal(before.giftCard.crossCurrencyRedemptionStrategy, "NONE");
    assert.ok((await post(`query ($id: ID!) { giftCard(id: $id) { code codeSha256 applicationKey issuedBy } }`, { id })).errors);
    const patch = { id, input: { note: "  Metadata  ", expiresOn: "2099-12-31" } };
    const edited = (await gql(edit, patch, ADMIN_TOKEN, "metadata")).result;
    assert.deepEqual(edited.userErrors, []);
    assert.equal(edited.giftCard.expiresOn, "2099-12-31");
    assert.equal(edited.giftCard.note, "Metadata");
    assert.deepEqual((await gql(edit, patch, ADMIN_TOKEN, "metadata")).result, edited);
    assert.equal((await gql(edit, { id, input: { note: "different" } }, ADMIN_TOKEN, "metadata")).result.giftCard, null);
    for (const input of [{ expiresOn: "2027-02-29" }, { expiresOn: "2027-13-01" }, {}, { note: "a".repeat(1001) }]) {
      const failed = (await gql(edit, { id, input })).result;
      assert.ok(failed.userErrors.length);
      assert.equal(failed.giftCard, null);
    }
    const off = (await gql(deactivate, { id }, ADMIN_TOKEN, "deactivate")).result;
    assert.deepEqual(off.userErrors, []);
    assert.equal(off.giftCard.enabled, false);
    assert.equal(off.giftCard.isRedeemable, false);
    assert.ok(off.giftCard.deactivatedAt);
    assert.deepEqual(off.giftCard.balance, before.giftCard.balance);
    assert.deepEqual((await gql(deactivate, { id }, ADMIN_TOKEN, "deactivate")).result, off);
    assert.deepEqual((await gql(read, { id })).giftCard, off.giftCard);
    const [stored] = await w.t.db.select({ version: giftCards.version, expires: giftCards.expiresAt }).from(giftCards)
      .where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.legacyId, 4011n)));
    assert.equal(stored.version, 3);
    assert.equal(stored.expires?.toISOString(), "2100-01-01T00:00:00.000Z");
    assert.deepEqual(await w.t.db.select({ id: giftCardLedger.id }).from(giftCardLedger), []);
  });

  test("counts and cursor pages share filters and distinguish active, redeemed, expired and unmatched currencies", async () => {
    const one = await seed(4111);
    const two = await seed(4112, 0n);
    const three = await seed(4113, 4000n, "JPY");
    const expired = (await gql(edit, { id: one, input: { expiresOn: "2020-02-29" } })).result;
    assert.equal(expired.giftCard.enabled, true);
    assert.equal(expired.giftCard.isRedeemable, false);
    assert.equal((await gql(read, { id: two })).giftCard.isRedeemable, false);
    assert.equal((await gql(read, { id: three })).giftCard.isRedeemable, false);
    const page = `query ($q: String!, $after: String) {
      giftCards(first: 1, sortKey: EXPIRES_ON, query: $q, after: $after) { nodes { id } pageInfo { hasNextPage endCursor } }
      bounded: giftCardsCount(query: $q, limit: 1) { count precision }
      total: giftCardsCount(query: $q, limit: null) { count precision }
    }`;
    const q = "id:>=4111 AND balance_status:full_or_partial";
    const first = await gql(page, { q });
    assert.deepEqual(first.giftCards.nodes, [{ id: one }]);
    assert.deepEqual(first.bounded, { count: 1, precision: "AT_LEAST" });
    assert.deepEqual(first.total, { count: 2, precision: "EXACT" });
    const next = await gql(page, { q, after: first.giftCards.pageInfo.endCursor });
    assert.deepEqual(next.giftCards.nodes, [{ id: three }]);
    assert.equal(next.giftCards.pageInfo.hasNextPage, false);
    assert.deepEqual((await gql(page, { q: "status:expired AND expires_on:2020-02-29" })).giftCards.nodes, [{ id: one }]);
    assert.deepEqual((await gql(page, { q: "initial_value:>50" })).giftCards.nodes, [{ id: three }]);
    assert.deepEqual((await gql(page, { q: "balance_status:empty" })).giftCards.nodes, [{ id: two }]);
    assert.ok((await post('{ giftCardsCount(savedSearchId:"invalid") { count } }', {})).errors);
    const cleared = (await gql(edit, { id: one, input: { expiresOn: null } })).result;
    assert.equal(cleared.giftCard.isRedeemable, true);
  });

  test("payment data and notes stay scoped across reads, search, mutations and approval requests", async () => {
    const id = await seed(4211);
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Install" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const reader = await install("Gift reader", ["read_gift_cards"]);
    const writer = await install("Gift editor", ["write_gift_cards"]);
    const unrelated = await install("Catalog", ["read_products"]);
    const other = await seedShop(w.t.db);
    const outsider = (await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    const variables = { id, input: { note: "PrivateCanary" } };
    const edited = (await gql(edit, variables)).result.giftCard;
    assert.equal(edited.note, "PrivateCanary");
    assert.deepEqual(await gql(read, { id }, outsider), { giftCard: null, node: null });
    assert.equal((await gql(deactivate, { id }, outsider)).result.userErrors[0].code, "GIFT_CARD_NOT_FOUND");
    const hidden = await gql(read, { id }, reader);
    assert.equal(hidden.node.note, null);
    assert.equal(hidden.giftCard.note, null);
    assert.equal(hidden.giftCard.lastCharacters, "4211");
    const search = `{ giftCardsCount(query:"note:PrivateCanary") { count } giftCards(query:"PrivateCanary",first:5) { nodes { id } } }`;
    assert.equal((await gql(search, {})).giftCardsCount.count, 1);
    assert.deepEqual(await gql(search, {}, reader), { giftCardsCount: { count: 0 }, giftCards: { nodes: [] } });
    const denied = await post(read, { id }, unrelated);
    assert.deepEqual(denied.errors.map((e: Json) => e.extensions.code), ["ACCESS_DENIED", "ACCESS_DENIED"]);
    assert.equal((await post(search, {}, unrelated)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await post(deactivate, { id }, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.match((await gql(edit, variables, writer)).result.userErrors[0].message, /Customer data access/);
    const updated = (await gql(edit, { id, input: { expiresOn: "2099-01-01" } }, writer)).result;
    assert.deepEqual(updated.userErrors, []);
    assert.equal(updated.giftCard.note, null);
    const pending = await post(deactivate, { id }, writer, "pending-gift-disable");
    assert.equal(pending.data.result.giftCard, null);
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal(pending.extensions.governance[0].action, "cm.gift_card.disable");
    const [stored] = await w.t.db.select({ action: govRequests.action }).from(govRequests).where(and(eq(govRequests.orgId, orgId),
      eq(govRequests.idempotencyKey, "pending-gift-disable")));
    assert.equal(stored.action, "cm.gift_card.disable");
    const live = (await gql(read, { id })).giftCard;
    assert.equal(live.enabled, true);
    assert.equal(live.note, "PrivateCanary");
  });
});
