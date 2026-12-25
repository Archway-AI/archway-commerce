// The merchant side of bulk unique codes: the paged list with search and counts, the CSV export, and the discounts/redeemcode_added and
// discounts/redeemcode_removed events (one outbox row and one Shopify-shaped webhook body per code). Expected values are written out by hand.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { assertMatchesSample, webhookProbe } from "../events/shopify/contract-support.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";

const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };

describe("redeem codes: list, export and events", () => {
  let s: MockShop;
  let other: MockShop;
  let probe: ReturnType<typeof webhookProbe>;
  let discountId: string;
  let otherDiscountId: string;

  const csv = async (shop: MockShop, id: string, orgId = shop.orgId) => {
    const res = await shop.app.request(`/admin/v1/orgs/${orgId}/discounts/${id}/redeem-codes/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    return { status: res.status, type: res.headers.get("content-type"), text: await res.text() };
  };
  const outboxOf = async (topic: string) => s.t_pool_rows("select payload from base.cm__outbox where org_id = $1 and topic = $2 order by created_at, id", [s.orgId, topic]);

  before(async () => {
    s = await mockShop("redeemparity", { events: config });
    other = await mockShop("redeemparityother", { events: config });
    probe = webhookProbe(s, config);
    await probe.subscribe("discounts/redeemcode_added", "discounts/redeemcode_removed");
    await s.ok("POST", "/discounts", { kind: "percentage", code: "VIP", title: "VIP", percentOff: 10 }, 201);
    discountId = (await s.one<{ id: string }>("select id from base.cm__discount_codes where org_id = $1 and code = 'VIP'", [s.orgId])).id;
    await other.ok("POST", "/discounts", { kind: "percentage", code: "VIP", title: "VIP", percentOff: 10 }, 201);
    otherDiscountId = (await other.one<{ id: string }>("select id from base.cm__discount_codes where org_id = $1 and code = 'VIP'", [other.orgId])).id;
  });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); await other.dropAll(); });

  test("an empty discount lists only its own first code in the totals", async () => {
    const res = await s.admin("GET", `/discounts/${discountId}/redeem-codes`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { codes: [], totalCount: 1, totalUsed: 0, matchCount: 0, pageInfo: { hasNextPage: false, nextCursor: null } });
  });

  test("adding codes lists them in creation order, pages by cursor and searches", async () => {
    const codes = ["vip-aaa", "VIP-BBB", "vip-ccc", "GOLD_1", "GOLD%2"];
    const added = await s.ok("POST", `/discounts/${discountId}/redeem-codes`, { codes }, 201);
    assert.equal(added.importedCount, 5);

    const all = (await s.admin("GET", `/discounts/${discountId}/redeem-codes`)).json;
    assert.deepEqual(all.codes.map((c: any) => c.code), ["VIP-AAA", "VIP-BBB", "VIP-CCC", "GOLD_1", "GOLD%2"]);
    assert.equal(all.totalCount, 6);
    assert.equal(all.matchCount, 5);
    assert.deepEqual(Object.keys(all.codes[0]).sort(), ["code", "createdAt", "id", "usedCount"]);
    assert.equal(Number.isNaN(Date.parse(all.codes[0].createdAt)), false);

    const page1 = (await s.admin("GET", `/discounts/${discountId}/redeem-codes?limit=2`)).json;
    assert.deepEqual(page1.codes.map((c: any) => c.code), ["VIP-AAA", "VIP-BBB"]);
    assert.equal(page1.pageInfo.hasNextPage, true);
    const page2 = (await s.admin("GET", `/discounts/${discountId}/redeem-codes?limit=2&cursor=${page1.pageInfo.nextCursor}`)).json;
    assert.deepEqual(page2.codes.map((c: any) => c.code), ["VIP-CCC", "GOLD_1"]);
    const page3 = (await s.admin("GET", `/discounts/${discountId}/redeem-codes?limit=2&cursor=${page2.pageInfo.nextCursor}`)).json;
    assert.deepEqual(page3.codes.map((c: any) => c.code), ["GOLD%2"]);
    assert.equal(page3.pageInfo.hasNextPage, false);

    const vip = (await s.admin("GET", "/discounts/" + discountId + "/redeem-codes?search=vip-")).json;
    assert.deepEqual(vip.codes.map((c: any) => c.code), ["VIP-AAA", "VIP-BBB", "VIP-CCC"]);
    assert.equal(vip.matchCount, 3);
    assert.equal(vip.totalCount, 6, "the search narrows the page, not the totals");
    // LIKE wildcards in a search are literal text.
    assert.deepEqual((await s.admin("GET", `/discounts/${discountId}/redeem-codes?search=${encodeURIComponent("%")}`)).json.codes.map((c: any) => c.code), ["GOLD%2"]);
    assert.deepEqual((await s.admin("GET", `/discounts/${discountId}/redeem-codes?search=${encodeURIComponent("_")}`)).json.codes.map((c: any) => c.code), ["GOLD_1"]);

    assert.equal((await s.admin("GET", `/discounts/${discountId}/redeem-codes?limit=0`)).status, 400);
    assert.equal((await s.admin("GET", `/discounts/${discountId}/redeem-codes?cursor=nope`)).status, 400);
  });

  test("totalUsed sums the uses of the first code and of every added code", async () => {
    await s.t_pool_rows("update base.cm__discount_redeem_codes set used_count = 2 where org_id = $1 and code = 'VIP-BBB'", [s.orgId]);
    await s.t_pool_rows("update base.cm__discount_codes set used_count = 1 where org_id = $1 and id = $2", [s.orgId, discountId]);
    const res = (await s.admin("GET", `/discounts/${discountId}/redeem-codes`)).json;
    assert.equal(res.totalUsed, 3);
    assert.equal(res.codes.find((c: any) => c.code === "VIP-BBB").usedCount, 2);
  });

  test("the CSV export holds the first code and every added code with uses, and escapes nothing it should not", async () => {
    const got = await csv(s, discountId);
    assert.equal(got.status, 200);
    assert.match(got.type ?? "", /^text\/csv/);
    const lines = got.text.trim().split("\r\n");
    assert.equal(lines[0], "Code,Times used,Created at");
    assert.equal(lines[1], "VIP,1,");
    assert.deepEqual(lines.slice(2).map((l) => l.split(",").slice(0, 2).join(",")), ["VIP-AAA,0", "VIP-BBB,2", "VIP-CCC,0", "GOLD_1,0", "GOLD%2,0"]);
    assert.equal(lines.length, 7);
  });

  const codesOf = (rows: { payload: unknown }[]) => rows.map((r) => (r.payload as { redeemCode: { code: string } }).redeemCode.code);

  test("discounts/redeemcode_added is queued once per stored code and is delivered in Shopify's one-code shape", async () => {
    const rows = await outboxOf("discounts/redeemcode_added");
    assert.deepEqual(codesOf(rows), ["VIP-AAA", "VIP-BBB", "VIP-CCC", "GOLD_1", "GOLD%2"]);
    const stored = (await s.admin("GET", `/discounts/${discountId}/redeem-codes`)).json.codes;
    assert.deepEqual(rows.map((r) => r.payload), stored.map((c: any) => ({ id: discountId, method: "code", redeemCode: { id: c.id, code: c.code } })));

    const got = (await probe.collect()).filter((d) => d.topic === "discounts/redeemcode_added");
    assert.equal(got.length, 5);
    for (const d of got) {
      assertMatchesSample("discounts/redeemcode_added", d.body);
      assert.deepEqual(Object.keys(d.body).sort(), ["admin_graphql_api_id", "redeem_code", "updated_at"]);
      assert.deepEqual(Object.keys(d.body.redeem_code).sort(), ["code", "id"]);
      assert.match(d.body.admin_graphql_api_id, /^gid:\/\/shopify\/DiscountCodeNode\/\d+$/);
      assert.match(d.body.redeem_code.id, /^gid:\/\/shopify\/DiscountRedeemCode\/\d+$/);
      assert.equal(new Date(d.body.updated_at).toISOString(), d.body.updated_at);
    }
    assert.equal(new Set(got.map((d) => d.body.admin_graphql_api_id)).size, 1, "every event names the same discount");
    assert.equal(new Set(got.map((d) => d.body.redeem_code.id)).size, 5, "every code has its own id");
    assert.deepEqual(got.map((d) => d.body.redeem_code.code).sort(), ["GOLD%2", "GOLD_1", "VIP-AAA", "VIP-BBB", "VIP-CCC"]);
  });

  test("an add that stores nothing queues no event; a partly refused add queues only the stored codes", async () => {
    const before = (await outboxOf("discounts/redeemcode_added")).length;
    const refused = await s.ok("POST", `/discounts/${discountId}/redeem-codes`, { codes: ["vip-aaa", "VIP"] }, 201);
    assert.equal(refused.importedCount, 0);
    assert.equal((await outboxOf("discounts/redeemcode_added")).length, before);

    const partly = await s.ok("POST", `/discounts/${discountId}/redeem-codes`, { codes: ["vip-aaa", "NEW-1", "NEW-1", "NEW-2"] }, 201);
    assert.equal(partly.importedCount, 2);
    const rows = await outboxOf("discounts/redeemcode_added");
    assert.deepEqual(codesOf(rows.slice(before)), ["NEW-1", "NEW-2"]);
  });

  test("deleting codes queues one discounts/redeemcode_removed per code; a refused delete queues none", async () => {
    const list = (await s.admin("GET", `/discounts/${discountId}/redeem-codes?search=NEW-`)).json;
    const [new1, new2] = list.codes.map((c: any) => c.id as string);
    const removedBefore = (await outboxOf("discounts/redeemcode_removed")).length;
    assert.equal((await s.admin("POST", `/discounts/${discountId}/redeem-codes/delete`, { ids: [new1, discountId] })).status, 400);
    assert.equal((await outboxOf("discounts/redeemcode_removed")).length, removedBefore);

    const done = await s.ok("POST", `/discounts/${discountId}/redeem-codes/delete`, { ids: [new1, new2, new1] });
    assert.equal(done.deletedCount, 2);
    const rows = await outboxOf("discounts/redeemcode_removed");
    assert.equal(rows.length, removedBefore + 2);
    assert.deepEqual(rows.slice(removedBefore).map((r) => r.payload).sort((a: any, b: any) => a.redeemCode.code.localeCompare(b.redeemCode.code)), [
      { id: discountId, method: "code", redeemCode: { id: new1, code: "NEW-1" } },
      { id: discountId, method: "code", redeemCode: { id: new2, code: "NEW-2" } },
    ]);

    const got = (await probe.collect()).filter((d) => d.topic === "discounts/redeemcode_removed");
    assert.equal(got.length, 2);
    for (const d of got) {
      assertMatchesSample("discounts/redeemcode_removed", d.body);
      assert.deepEqual(Object.keys(d.body).sort(), ["admin_graphql_api_id", "redeem_code", "updated_at"]);
    }
    assert.deepEqual(got.map((d) => d.body.redeem_code.code).sort(), ["NEW-1", "NEW-2"]);
  });

  test("a discount of another shop, an unknown discount and an automatic discount are not found", async () => {
    // other's discount id asked of this shop, and this shop's id asked of the other shop's org
    assert.equal((await s.admin("GET", `/discounts/${otherDiscountId}/redeem-codes`)).status, 404);
    assert.equal((await csv(s, otherDiscountId)).status, 404);
    assert.equal((await other.admin("GET", `/discounts/${discountId}/redeem-codes`)).status, 404);
    assert.equal((await csv(other, discountId)).status, 404);
    assert.equal((await s.admin("GET", `/discounts/${crypto.randomUUID()}/redeem-codes`)).status, 404);
    await s.ok("POST", "/discounts", { kind: "free_shipping", method: "automatic", title: "Auto" }, 201);
    const auto = (await s.one<{ id: string }>("select id from base.cm__discount_codes where org_id = $1 and method = 'automatic'", [s.orgId])).id;
    assert.equal((await s.admin("GET", `/discounts/${auto}/redeem-codes`)).status, 404);
    // the other shop saw none of this shop's codes
    assert.equal((await other.admin("GET", `/discounts/${otherDiscountId}/redeem-codes`)).json.totalCount, 1);
    assert.equal((await other.one<{ n: number }>("select count(*)::int n from base.cm__outbox where topic like 'discounts/redeemcode_%'", [])).n, 0);
  });

  test("the list and the export need a key", async () => {
    assert.equal((await s.admin("GET", `/discounts/${discountId}/redeem-codes`, undefined, null)).status, 401);
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}/discounts/${discountId}/redeem-codes/export.csv`);
    assert.equal(res.status, 401);
  });
});
