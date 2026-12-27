// BULKCODE1: a code discount's codes added in bulk (discountRedeemCodeBulkAdd), read back (discountRedeemCodeBulkCreation, the discount's codes),
// deleted (discountCodeRedeemCodeBulkDelete), and redeemed through the real cart, checkout route and Stripe webhook (FakeStripe).
// Expected values are written out by hand: the seeded Large Tee is 10.00 CAD, the shop ships free, and "Spring" is 25% off, once per code.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, count, eq, sql } from "drizzle-orm";
import { createDiscount } from "../admin/pricing.ts";
import { discountInput } from "../admin/pricing-input.ts";
import { deleteRedeemCodes } from "../admin/redeem-codes.ts";
import { createApp, installApp } from "../apps/store.ts";
import { writeCart } from "../cart/cart.ts";
import { countCodeUse } from "../cart/store.ts";
import { pgError } from "../checkout/db-errors.ts";
import { seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, discountCodes, discountRedeemCodeBulkCreations, discountRedeemCodes, govRequests, orderDiscounts, orders } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, deliver, startCheckout, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const OTHER_TOKEN = testKey("bulkcode-other-shop-admin-token");
const ERRORS = "userErrors { field message code }";
const CREATION = `id done codesCount importedCount failedCount
  codes(first: 10) { nodes { code discountRedeemCode { code asyncUsageCount } errors { field message code } } }
  discountCode { id codeDiscount { ... on DiscountCodeBasic { title } } }`;
const ADD = `mutation($id: ID!, $codes: [DiscountRedeemCodeInput!]!) { discountRedeemCodeBulkAdd(discountId: $id, codes: $codes) { bulkCreation { ${CREATION} } ${ERRORS} } }`;
const CREATE = `mutation($d: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $d) { codeDiscountNode { id } ${ERRORS} } }`;
const codesOf = (...codes: string[]) => codes.map((code) => ({ code }));

function requestCheckout(w: World, cart: { token: string; key: string }) {
  return withOrg(w.shop.orgId, () => w.app.request(`/checkout/${cart.token}?key=${cart.key}`));
}

describe("Admin GraphQL: bulk discount codes", () => {
  let w: World;
  let restoreLog: () => void;
  let discountGid: string;
  let discountId: string;

  const gqlAs = async (token: string, document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { data?: any; errors?: any[] };
  };
  const gql = async (document: string, variables: Json = {}, token = ADMIN_TOKEN) => {
    const body = await gqlAs(token, document, variables);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const requestsOf = async (orgId: string, action: string) =>
    (await w.t.db.select({ n: count() }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, action))))[0].n;
  const codeRows = async (orgId: string) => w.t.db.select().from(discountRedeemCodes).where(eq(discountRedeemCodes.orgId, orgId));
  const createDiscount = async (code: string, token = ADMIN_TOKEN) => {
    const data = await gql(CREATE, { d: { title: "Spring", code, startsAt: "2026-01-01T00:00:00Z", usageLimit: 1, customerGets: { value: { percentage: 0.25 }, items: { all: true } } } }, token);
    assert.deepEqual(data.discountCodeBasicCreate.userErrors, []);
    return data.discountCodeBasicCreate.codeDiscountNode.id as string;
  };
  /** A cart of two Large Tees (20.00) with `codes`, made by the real cart code; what the cart says of each code. */
  const cartWith = async (codes: string[], email = "ada@example.com") => {
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 2 }], discountCodes: codes, buyerIdentity: { email } } });
    assert.ok(cart, JSON.stringify(userErrors));
    return { token: cart.credentials.token, key: cart.credentials.key, id: cart.cart.id, codes: cart.pricing.discountCodes, discountMinor: cart.pricing.discountMinor };
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("bulkcodes", { flatShippingMinor: 0n });
    discountGid = await createDiscount("SPRING");
    discountId = discountGid.split("/").at(-1)!;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("a bulk add imports the good codes and refuses each bad one on its own, in one transaction and one governance request", async () => {
    const long = "L".repeat(256);
    const data = await gql(ADD, { id: discountGid, codes: codesOf("SPRING-001", "spring-002", "SPRING-001", "save10", "   ", "A\nB", long) });
    const out = data.discountRedeemCodeBulkAdd;
    assert.deepEqual(out.userErrors, []);
    assert.match(out.bulkCreation.id, /^gid:\/\/shopify\/DiscountRedeemCodeBulkCreation\/[0-9a-f-]{36}$/);
    const matches = await gql(`{
      byCode: discountNodesCount(query: "code:spring-001") { count }
      byText: discountNodes(first: 5,query: "spring-002") { nodes { id } }
    }`);
    assert.equal(matches.byCode.count, 1);
    assert.deepEqual(matches.byText.nodes, [{ id: discountGid }]);
    const byCode = await gql(`{
      first: codeDiscountNodeByCode(code: "spring") { id }
      additional: codeDiscountNodeByCode(code: "Spring-001") { id }
      absent: codeDiscountNodeByCode(code: "NotIssued") { id }
    }`);
    const counted = await gql(`{
      allSpring: discountCodesCount(query: "spring") { count precision }
      capped: discountCodesCount(query: "spring-00 AND times_used:0", limit: 1) { count precision }
    }`);
    assert.deepEqual(counted, { allSpring: { count: 3, precision: "EXACT" }, capped: { count: 1, precision: "AT_LEAST" } });
    assert.deepEqual(byCode, { first: { id: discountGid }, additional: { id: discountGid }, absent: null });
    assert.deepEqual({ ...out.bulkCreation, id: undefined }, {
      id: undefined, done: true, codesCount: 7, importedCount: 2, failedCount: 5,
      codes: { nodes: [
        { code: "SPRING-001", discountRedeemCode: { code: "SPRING-001", asyncUsageCount: 0 }, errors: [] },
        { code: "spring-002", discountRedeemCode: { code: "SPRING-002", asyncUsageCount: 0 }, errors: [] },
        { code: "SPRING-001", discountRedeemCode: null, errors: [{ field: ["code"], message: "Codes must be unique within BulkDiscountCodeCreation", code: null }] },
        { code: "save10", discountRedeemCode: null, errors: [{ field: ["code"], message: "Code must be unique. Please try a different code.", code: "TAKEN" }] },
        { code: "   ", discountRedeemCode: null, errors: [{ field: ["code"], message: "Code can't be blank", code: "BLANK" }] },
        { code: "A\nB", discountRedeemCode: null, errors: [{ field: ["code"], message: "Code can't contain a line break", code: "INVALID" }] },
        { code: long, discountRedeemCode: null, errors: [{ field: ["code"], message: "Code is too long (maximum is 255 characters)", code: "TOO_LONG" }] },
      ] },
      discountCode: { id: discountGid, codeDiscount: { title: "Spring" } },
    });
    assert.deepEqual((await codeRows(w.shop.orgId)).map((r) => r.code).sort(), ["SPRING-001", "SPRING-002"]);
    assert.equal(await requestsOf(w.shop.orgId, "cm.discount.redeem_codes_add"), 1);
  });

  test("100 codes are 100 rows, one creation and one governance request; a replay of the same call imports none of them again", async () => {
    const codes = Array.from({ length: 100 }, (_, i) => `BATCH-${String(i).padStart(3, "0")}`);
    const first = (await gql(ADD, { id: discountGid, codes: codesOf(...codes) })).discountRedeemCodeBulkAdd;
    assert.deepEqual([first.bulkCreation.codesCount, first.bulkCreation.importedCount, first.bulkCreation.failedCount], [100, 100, 0]);
    assert.equal((await codeRows(w.shop.orgId)).filter((r) => r.code.startsWith("BATCH-")).length, 100);
    assert.equal(await requestsOf(w.shop.orgId, "cm.discount.redeem_codes_add"), 2);

    const replay = (await gql(ADD, { id: discountGid, codes: codesOf(...codes) })).discountRedeemCodeBulkAdd;
    assert.deepEqual([replay.bulkCreation.codesCount, replay.bulkCreation.importedCount, replay.bulkCreation.failedCount], [100, 0, 100]);
    assert.deepEqual(replay.bulkCreation.codes.nodes[0].errors, [{ field: ["code"], message: "Code must be unique. Please try a different code.", code: "TAKEN" }]);
    assert.equal((await codeRows(w.shop.orgId)).filter((r) => r.code.startsWith("BATCH-")).length, 100);
  });

  test("more than 250 codes is a top-level MAX_INPUT_SIZE_EXCEEDED error and writes nothing", async () => {
    const before = (await codeRows(w.shop.orgId)).length;
    const body = await gqlAs(ADMIN_TOKEN, ADD, { id: discountGid, codes: codesOf(...Array.from({ length: 251 }, (_, i) => `OVER-${i}`)) });
    assert.deepEqual(body.errors?.map((e) => [e.message, e.extensions?.code]), [["The input array size of 251 is greater than the maximum allowed of 250.", "MAX_INPUT_SIZE_EXCEEDED"]]);
    assert.equal(body.data?.discountRedeemCodeBulkAdd ?? null, null);
    assert.equal((await codeRows(w.shop.orgId)).length, before);
  });

  test("a discountId that names no code discount of this shop is INVALID on discountId", async () => {
    const [automatic] = await w.t.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: crypto.randomUUID(), method: "automatic", code: null, title: "Auto", kind: "percentage", percentOff: "5.00" }).returning();
    for (const id of ["gid://shopify/DiscountCodeNode/00000000-0000-7000-8000-000000000000", `gid://shopify/DiscountCodeNode/${automatic.id}`, "gid://shopify/Product/1"]) {
      const out = (await gql(ADD, { id, codes: codesOf("NOPE-1") })).discountRedeemCodeBulkAdd;
      assert.deepEqual(out, { bulkCreation: null, userErrors: [{ field: ["discountId"], message: "Code discount does not exist.", code: "INVALID" }] });
    }
  });

  test("discountRedeemCodeBulkCreation reads a creation back, and the discount's codes page over its first code and the added ones", async () => {
    const [creation] = await w.t.db.select().from(discountRedeemCodeBulkCreations).where(and(eq(discountRedeemCodeBulkCreations.orgId, w.shop.orgId), eq(discountRedeemCodeBulkCreations.importedCount, 2)));
    const read = await gql(`query($id: ID!) { discountRedeemCodeBulkCreation(id: $id) { codesCount importedCount failedCount done codes(first: 2) { nodes { code } pageInfo { hasNextPage } } } }`,
      { id: `gid://shopify/DiscountRedeemCodeBulkCreation/${creation.id}` });
    assert.deepEqual(read.discountRedeemCodeBulkCreation, { codesCount: 7, importedCount: 2, failedCount: 5, done: true, codes: { nodes: [{ code: "SPRING-001" }, { code: "spring-002" }], pageInfo: { hasNextPage: true } } });

    const page = `query($id: ID!, $after: String, $q: String) { codeDiscountNode(id: $id) { codeDiscount { ... on DiscountCodeBasic {
      codesCount { count precision } asyncUsageCount
      codes(first: 2, after: $after, query: $q) { nodes { code asyncUsageCount } pageInfo { hasNextPage endCursor } } } } } }`;
    const one = (await gql(page, { id: discountGid })).codeDiscountNode.codeDiscount;
    assert.deepEqual(one.codesCount, { count: 103, precision: "EXACT" });
    assert.deepEqual(one.codes.nodes, [{ code: "SPRING", asyncUsageCount: 0 }, { code: "SPRING-001", asyncUsageCount: 0 }]);
    assert.equal(one.codes.pageInfo.hasNextPage, true);
    const two = (await gql(page, { id: discountGid, after: one.codes.pageInfo.endCursor })).codeDiscountNode.codeDiscount;
    assert.deepEqual(two.codes.nodes, [{ code: "SPRING-002", asyncUsageCount: 0 }, { code: "BATCH-000", asyncUsageCount: 0 }]);
    const found = (await gql(page, { id: discountGid, q: "spring-00" })).codeDiscountNode.codeDiscount;
    assert.deepEqual(found.codes.nodes, [{ code: "SPRING-001", asyncUsageCount: 0 }, { code: "SPRING-002", asyncUsageCount: 0 }]);
    assert.equal(found.codes.pageInfo.hasNextPage, false);
  });

  test("a bulk code checks out like the discount's own code: priced, counted once, recorded on the order, and then used up", async () => {
    const cart = await cartWith(["spring-001"]);
    assert.deepEqual(cart.codes.map((c) => [c.code, c.applicable]), [["spring-001", true]]);
    assert.equal(cart.discountMinor, 500n);
    const started = await startCheckout(w, cart);
    // 2 x 10.00 = 20.00, 25% off = 5.00, free shipping: 15.00.
    assert.deepEqual([started.checkout.subtotalMinor, started.checkout.discountMinor, started.checkout.totalMinor], [2000n, 500n, 1500n]);
    assert.deepEqual(started.checkout.discountCodes, ["SPRING-001"]);
    const counts = async () => Object.fromEntries((await codeRows(w.shop.orgId)).filter((r) => r.code.startsWith("SPRING")).map((r) => [r.code, r.usedCount]));
    assert.deepEqual(await counts(), { "SPRING-001": 1, "SPRING-002": 0 });
    const [discount] = await w.t.db.select().from(discountCodes).where(eq(discountCodes.id, discountId));
    assert.equal(discount.usedCount, 0);

    const paid = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 1500, email: "ada@example.com" })));
    assert.equal(paid.status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
    assert.deepEqual([order.subtotalMinor, order.discountMinor, order.totalMinor], [2000n, 500n, 1500n]);
    const recorded = await w.t.db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, w.shop.orgId), eq(orderDiscounts.orderId, order.id)));
    assert.deepEqual(recorded.map((d) => [d.code, d.discountCodeId, d.amountMinor]), [["SPRING-001", discountId, 500n]]);
    const graph = await gql(`query($id: ID!) { order(id: $id) { discountCodes } }`, { id: `gid://shopify/Order/${order.legacyId}` });
    assert.deepEqual(graph.order.discountCodes, ["SPRING-001"]);
    assert.deepEqual(await counts(), { "SPRING-001": 1, "SPRING-002": 0 });

    // The limit is one use per code: SPRING-001 is used up, SPRING-002 is not.
    const again = await cartWith(["SPRING-001"], "bea@example.com");
    assert.deepEqual(again.codes.map((c) => [c.code, c.applicable]), [["SPRING-001", false]]);
    const other = await cartWith(["SPRING-002"], "bea@example.com");
    assert.deepEqual(other.codes.map((c) => [c.code, c.applicable]), [["SPRING-002", true]]);
    // Two codes of one discount in one cart: the discount applies once.
    const both = await cartWith(["SPRING-002", "BATCH-001"], "cy@example.com");
    assert.deepEqual(both.codes.map((c) => [c.code, c.applicable]), [["SPRING-002", true], ["BATCH-001", false]]);

    const usage = await gql(`query($id: ID!) { codeDiscountNode(id: $id) { codeDiscount { ... on DiscountCodeBasic { asyncUsageCount codes(first: 2, query: "SPRING-001") { nodes { code asyncUsageCount } } } } } }`, { id: discountGid });
    assert.deepEqual(usage.codeDiscountNode.codeDiscount, { asyncUsageCount: 1, codes: { nodes: [{ code: "SPRING-001", asyncUsageCount: 1 }] } });
  });

  test("a code used past its limit by a second checkout is refused by the database, and the invariants hold", async () => {
    // Two carts priced while SPRING-002 was free; the first checkout counts its one use. The second checkout prices its cart again when it
    // starts, finds the code used up, and opens without it. (Two checkouts that both price the code before either counts it: see the race test below.)
    const a = await cartWith(["SPRING-002"], "dee@example.com");
    const b = await cartWith(["SPRING-002"], "eve@example.com");
    await startCheckout(w, a);
    const res = await requestCheckout(w, b);
    assert.equal(res.status, 200);
    const [bOpen] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, b.id), eq(checkouts.status, "open")));
    assert.deepEqual(bOpen.discountCodes, []);
    const [row] = (await codeRows(w.shop.orgId)).filter((r) => r.code === "SPRING-002");
    assert.equal(row.usedCount, 1);
    // Two checkouts that both priced the code before either counted it: the second count is refused by the database, on the code's own table.
    await assert.rejects(withTx(w.t.db, (tx) => countCodeUse(tx, w.shop.orgId, "spring-002", 1)), (e: unknown) => {
      const pg = pgError(e);
      return pg?.code === "23514" && pg.table === "cm__discount_redeem_codes";
    });
    assert.equal((await codeRows(w.shop.orgId)).find((r) => r.code === "SPRING-002")!.usedCount, 1);
    const { readFileSync } = await import("node:fs");
    const sqlText = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
    const broken = (await w.t.pool.query(sqlText)).rows.filter((r: Record<string, string>) => Object.values(r)[0]?.startsWith("discount_"));
    assert.deepEqual(broken, []);
  });

  test("bulk delete removes the named codes and only those; the discount's first code is not one of them", async () => {
    const rows = (await codeRows(w.shop.orgId)).filter((r) => r.code === "BATCH-098" || r.code === "BATCH-099");
    const DELETE = `mutation($id: ID!, $ids: [ID!], $search: String) { discountCodeRedeemCodeBulkDelete(discountId: $id, ids: $ids, search: $search) { job { done } ${ERRORS} } }`;
    const out = (await gql(DELETE, { id: discountGid, ids: rows.map((r) => `gid://shopify/DiscountRedeemCode/${r.id}`) })).discountCodeRedeemCodeBulkDelete;
    assert.deepEqual(out, { job: { done: true }, userErrors: [] });
    assert.deepEqual((await codeRows(w.shop.orgId)).filter((r) => r.code === "BATCH-098" || r.code === "BATCH-099"), []);
    assert.equal(await requestsOf(w.shop.orgId, "cm.discount.redeem_codes_delete"), 1);
    const first = (await gql(DELETE, { id: discountGid, ids: [`gid://shopify/DiscountRedeemCode/${discountId}`] })).discountCodeRedeemCodeBulkDelete;
    assert.deepEqual(first.userErrors.map((e: { field: string[]; code: string }) => [e.field, e.code]), [[["ids"], "INVALID"]]);
    const search = (await gql(DELETE, { id: discountGid, search: "code:BATCH OR code:SPRING" })).discountCodeRedeemCodeBulkDelete;
    assert.deepEqual(search.userErrors.map((e: { field: string[]; code: string }) => [e.field, e.code]), [[["search"], "INVALID"]]);
    assert.equal((await codeRows(w.shop.orgId)).filter((r) => r.code.startsWith("BATCH-")).length, 98);
    // A code of another discount is not this discount's to delete: refused, and nothing is deleted.
    const winterGid = await createDiscount("WINTER");
    assert.equal((await gql(ADD, { id: winterGid, codes: codesOf("WINTER-1") })).discountRedeemCodeBulkAdd.bulkCreation.importedCount, 1);
    const [winter1] = (await codeRows(w.shop.orgId)).filter((r) => r.code === "WINTER-1");
    const foreign = (await gql(DELETE, { id: discountGid, ids: [`gid://shopify/DiscountRedeemCode/${winter1.id}`] })).discountCodeRedeemCodeBulkDelete;
    assert.deepEqual(foreign, { job: null, userErrors: [{ field: ["ids"], message: "A code id is not a code of this discount", code: "INVALID" }] });
    assert.equal((await codeRows(w.shop.orgId)).filter((r) => r.code === "WINTER-1").length, 1);
  });

  test("an app token needs write_discounts (ACCESS_DENIED without it); with it the add is governed like discountCodeBasicCreate: proposed, not run", async () => {
    const tokenWith = (scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, w.shop.orgId, { title: `Codes ${scopes.join(" ")}`, kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const reader = await tokenWith(["read_discounts"]);
    const before = (await codeRows(w.shop.orgId)).length;
    const denied = await gqlAs(reader, ADD, { id: discountGid, codes: codesOf("APP-1") });
    assert.equal(denied.errors?.[0]?.extensions?.code, "ACCESS_DENIED");
    assert.equal((await codeRows(w.shop.orgId)).length, before);

    // cm.discount.redeem_codes_add is level 1, as cm.discount.create is: an app's request waits for a person.
    const writer = await tokenWith(["write_discounts"]);
    const out = (await gql(ADD, { id: discountGid, codes: codesOf("APP-1") }, writer)).discountRedeemCodeBulkAdd;
    assert.deepEqual([out.bulkCreation, out.userErrors.map((e: { code: string }) => e.code)], [null, ["PENDING_APPROVAL"]]);
    const create = (await gql(CREATE, { d: { title: "App", code: "APP-ONE", startsAt: "2026-01-01T00:00:00Z", customerGets: { value: { percentage: 0.1 }, items: { all: true } } } }, writer)).discountCodeBasicCreate;
    assert.deepEqual(create.userErrors.map((e: { code: string }) => e.code), ["PENDING_APPROVAL"]);
    assert.equal((await codeRows(w.shop.orgId)).length, before);
  });

  test("two shops: the same code lives in each, a shop cannot touch or read the other's, and errors never name the other shop's codes", async () => {
    const other = await seedShop(w.t.db, { stockB: 100, flatShippingMinor: 0n });
    await seedKey(w.t.db, other.orgId, OTHER_TOKEN);
    const otherGid = await createDiscount("AUTUMN", OTHER_TOKEN);
    const theirs = (await gql(ADD, { id: otherGid, codes: codesOf("SPRING-001", "ONLY-THERE") }, OTHER_TOKEN)).discountRedeemCodeBulkAdd;
    assert.deepEqual([theirs.bulkCreation.importedCount, theirs.bulkCreation.failedCount], [2, 0]);
    assert.deepEqual((await codeRows(other.orgId)).map((r) => r.code).sort(), ["ONLY-THERE", "SPRING-001"]);

    // This shop adds ONLY-THERE as its own code, and cannot add to, read, or delete from the other shop's discount.
    const mine = (await gql(ADD, { id: discountGid, codes: codesOf("ONLY-THERE") })).discountRedeemCodeBulkAdd;
    assert.deepEqual([mine.bulkCreation.importedCount, mine.bulkCreation.codes.nodes[0].errors], [1, []]);
    const foreign = (await gql(ADD, { id: otherGid, codes: codesOf("X-1") })).discountRedeemCodeBulkAdd;
    assert.deepEqual(foreign, { bulkCreation: null, userErrors: [{ field: ["discountId"], message: "Code discount does not exist.", code: "INVALID" }] });
    assert.equal((await gql(`query($id: ID!) { discountRedeemCodeBulkCreation(id: $id) { id } }`, { id: theirs.bulkCreation.id })).discountRedeemCodeBulkCreation, null);
    assert.equal((await gql(`query($id: ID!) { codeDiscountNode(id: $id) { id } }`, { id: otherGid })).codeDiscountNode, null);

    // A code taken in this shop is refused naming only the code that was sent.
    const taken = (await gql(ADD, { id: discountGid, codes: codesOf("only-there") })).discountRedeemCodeBulkAdd;
    assert.deepEqual(taken.bulkCreation.codes.nodes[0], { code: "only-there", discountRedeemCode: null, errors: [{ field: ["code"], message: "Code must be unique. Please try a different code.", code: "TAKEN" }] });

    // SPRING-001 is used up in this shop; in the other shop it is the other shop's own code, unused, and prices at its 25%.
    const { cart } = await writeCart(other.ctx, { kind: "create", input: { lines: [{ merchandiseId: other.B.gid, quantity: 2 }], discountCodes: ["SPRING-001"] } });
    assert.deepEqual(cart!.pricing.discountCodes.map((c) => [c.code, c.applicable]), [["SPRING-001", true]]);
    assert.equal(cart!.pricing.discountMinor, 500n);
  });

  test("a code can not be both a discount's first code and a bulk code: discountCodeBasicCreate refuses a code added in bulk", async () => {
    const data = await gql(CREATE, { d: { title: "Clash", code: "spring-002", startsAt: "2026-01-01T00:00:00Z", customerGets: { value: { percentage: 0.1 }, items: { all: true } } } });
    assert.equal(data.discountCodeBasicCreate.codeDiscountNode, null);
    assert.deepEqual(data.discountCodeBasicCreate.userErrors.map((e: { field: string[] }) => e.field), [["basicCodeDiscount", "code"]]);
  });

  // discountCodeBasicCreate keeps a code only when its upper case is ASCII (src/admin/pricing-input.ts). A bulk code outside ASCII would be stored
  // as no shopper types it (maße as MASSE, \uFB0050 as FF50), or share a lower case with another code (U+212A KELVIN SIGN and K): refused.
  test("a bulk add refuses each code with a character outside ASCII with its own INVALID error, and imports the rest", async () => {
    const sent = ["ma\u00DFe", "ASCII-1", "\u212A10", "CAF\u00C9", "\uFB0050", "BYP-\u00C550", "BYP-\u212650", "BYP-\u039850", "pa\u1E9E1", "ascii-2"];
    const out = (await gql(ADD, { id: discountGid, codes: codesOf(...sent) })).discountRedeemCodeBulkAdd;
    assert.deepEqual(out.userErrors, []);
    const outside = { field: ["code"], message: "Code can only contain ASCII characters", code: "INVALID" };
    assert.deepEqual(out.bulkCreation.codes.nodes.map((n: any) => [n.code, n.discountRedeemCode?.code ?? null, n.errors]),
      sent.map((code) => (/^[\x00-\x7F]*$/.test(code) ? [code, code.toUpperCase(), []] : [code, null, [outside]])));
    assert.deepEqual([out.bulkCreation.importedCount, out.bulkCreation.failedCount], [2, 8]);
  });

  test("a bulk code is found as a first code is: MASSE is found as masse, and Maße is not that code in lower case", async () => {
    const out = (await gql(ADD, { id: discountGid, codes: codesOf("MASSE") })).discountRedeemCodeBulkAdd;
    assert.deepEqual(out.bulkCreation.codes.nodes[0].discountRedeemCode, { code: "MASSE", asyncUsageCount: 0 });
    assert.deepEqual((await cartWith(["masse"], "fay@example.com")).codes.map((c) => [c.code, c.applicable]), [["masse", true]]);
    assert.deepEqual((await cartWith(["Maße"], "fay@example.com")).codes.map((c) => [c.code, c.applicable]), [["Maße", false]]);
  });

  test("a discount's usage limit can not be lowered below the uses of any of its codes", async () => {
    const [trio] = await w.t.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: crypto.randomUUID(), code: "TRIO", kind: "percentage", percentOff: "10.00", usageLimit: 3 }).returning();
    await w.t.db.insert(discountRedeemCodes).values({ orgId: w.shop.orgId, id: crypto.randomUUID(), discountId: trio.id, code: "TRIO-1", usedCount: 2 });
    const lowered = await w.admin(`/discounts/${trio.id}`, { usageLimit: 1, expectedVersion: 1 }, "PATCH");
    assert.equal(lowered.status, 409, await lowered.text());
    const kept = await w.admin(`/discounts/${trio.id}`, { usageLimit: 2, expectedVersion: 1 }, "PATCH");
    assert.equal(kept.status, 200, await kept.text());
  });

  test("search and saved-search selection share the code connection and protect primary codes", async () => {
    const id = await createDiscount("AUGUST");
    await gql(ADD, { id, codes: codesOf("AUGUST-KEEP", "FALL-1", "FALL-2", "AUTUMN-KEEP") });
    const query = `mutation { savedSearchCreate(input:{name:"Fall",query:"code:'fall'",resourceType:DISCOUNT_REDEEM_CODE}){savedSearch{id} userErrors{message}} }`;
    const saved = (await gql(query)).savedSearchCreate.savedSearch.id;
    const read = `query($id:ID!,$saved:ID!) { codeDiscountNode(id:$id) { codeDiscount { ... on DiscountCodeBasic {
      codes(first:10, savedSearchId:$saved, sortKey:CODE) { nodes { code } }
    } } } }`;
    const codes = async () => (await gql(read, { id, saved })).codeDiscountNode.codeDiscount.codes.nodes;
    assert.deepEqual(await codes(), [{ code: "FALL-1" }, { code: "FALL-2" }]);
    const del = `mutation($id:ID!,$saved:ID,$search:String) {
      result:discountCodeRedeemCodeBulkDelete(discountId:$id,savedSearchId:$saved,search:$search){job{done} ${ERRORS}}
    }`;
    assert.equal((await gql(del, { id, search: "code:AUGUST" })).result.job, null);
    assert.equal((await gql(del, { id, saved, search: "code:FALL" })).result.job, null);
    assert.deepEqual((await gql(del, { id, saved })).result, { job: { done: true }, userErrors: [] });
    assert.deepEqual(await codes(), []);
    assert.equal((await gql(del, { id, search: "code:AUTUMN-KEEP" })).result.job.done, true);
    const remaining = (await codeRows(w.shop.orgId)).filter(row => row.discountId === id.split("/").at(-1));
    assert.deepEqual(remaining.map(row => row.code), ["AUGUST-KEEP"]);
  });
});

describe("the checkout lookup of a bulk code uses an index, whatever the number of codes", () => {
  let w: World;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("bulkcodesix", { flatShippingMinor: 0n });
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("200,000 codes: the lookup by code is an index scan on (org_id, code), as with 10", async () => {
    const [d] = await w.t.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: crypto.randomUUID(), code: "BIG", kind: "percentage", percentOff: "10.00" }).returning();
    const plan = async () => {
      await w.t.pool.query("analyze base.cm__discount_redeem_codes");
      const { rows } = await w.t.pool.query(`explain (analyze, buffers, format json)
        select r.code, r.used_count, d.id from base.cm__discount_redeem_codes r
        join base.cm__discount_codes d on d.org_id = r.org_id and d.id = r.discount_id
        where r.org_id = $1 and d.method = 'code' and r.code = any($2::text[])`, [w.shop.orgId, ["BIG-000007"]]);
      return JSON.stringify(rows[0]["QUERY PLAN"]);
    };
    const fill = (from: number, to: number) => w.t.pool.query(`insert into base.cm__discount_redeem_codes (org_id, id, discount_id, code)
      select $1, gen_random_uuid(), $2, 'BIG-' || lpad(n::text, 6, '0') from generate_series($3::int, $4::int) n`, [w.shop.orgId, d.id, from, to]);
    await fill(0, 199_999);
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__discount_redeem_codes")).rows[0].n, 200_000);
    const big = await plan();
    assert.match(big, /"Index Name":"cm__discount_redeem_codes_org_id_code_key"/, big);
    assert.doesNotMatch(big, /"Node Type":"Seq Scan","[^{]*"Relation Name":"cm__discount_redeem_codes"/, big);
    console.log(`plan with 200000 codes: ${big}`);

    // A page of the discount's codes, and the next one, through Admin GraphQL.
    const page = `query($id: ID!, $after: String) { codeDiscountNode(id: $id) { codeDiscount { ... on DiscountCodeBasic { codesCount { count } codes(first: 2, after: $after) { nodes { code } pageInfo { endCursor } } } } } }`;
    const ask = async (after?: string) => {
      const res = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: page, variables: { id: `gid://shopify/DiscountCodeNode/${d.id}`, after } }) });
      return ((await res.json()) as { data: any }).data.codeDiscountNode.codeDiscount;
    };
    const first = await ask();
    assert.equal(first.codesCount.count, 200_001);
    assert.equal(first.codes.nodes.length, 2);
    const next = await ask(first.codes.pageInfo.endCursor);
    assert.equal(next.codes.nodes.length, 2);
    assert.ok(!next.codes.nodes.some((n: { code: string }) => n.code === first.codes.nodes[1].code));

    // And through the real cart code: the 150,000th code prices.
    const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }], discountCodes: ["big-150000"] } });
    assert.deepEqual(cart!.pricing.discountCodes.map((c) => [c.code, c.applicable]), [["big-150000", true]]);
  });
});

// BULKCODE2: a use is counted and given back by the code's text (countCodeUse), so a code a live checkout or order still carries must not be
// deleted: deleted and added again, the old order's cancel would give its use back to the new code, and a limit-1 code would be used twice.
describe("bulk delete refuses a code that an open checkout or a live order carries", () => {
  let w: World;
  let restoreLog: () => void;
  let discountGid: string;
  let discountId: string;
  const DELETE = `mutation($id: ID!, $ids: [ID!]) { discountCodeRedeemCodeBulkDelete(discountId: $id, ids: $ids) { job { done } ${ERRORS} } }`;
  const inUse = (code: string) => `Code ${code} can't be deleted: an open checkout or an order still uses it`;

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const rowOf = async (code: string) => (await w.t.db.select().from(discountRedeemCodes).where(and(eq(discountRedeemCodes.orgId, w.shop.orgId), eq(discountRedeemCodes.code, code))))[0];
  const add = async (...codes: string[]) => {
    const out = (await gql(ADD, { id: discountGid, codes: codesOf(...codes) })).discountRedeemCodeBulkAdd;
    assert.deepEqual(out.userErrors, []);
    return out.bulkCreation;
  };
  const del = async (...codes: string[]) => {
    const ids = await Promise.all(codes.map(async (c) => `gid://shopify/DiscountRedeemCode/${(await rowOf(c)).id}`));
    return (await gql(DELETE, { id: discountGid, ids })).discountCodeRedeemCodeBulkDelete;
  };
  const waitForLockChain = async (holderPid: number, depth: 1 | 2) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const { rows } = await w.t.pool.query<{ pid: number; blockers: number[] }>(`
        select pid, pg_blocking_pids(pid) as blockers from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      const checkout = rows.find((r) => r.blockers.includes(holderPid));
      if (checkout && (depth === 1 || rows.some((r) => r.blockers.includes(checkout.pid)))) return;
      assert.ok(Date.now() < deadline, depth === 1 ? "checkout did not block on holder" : "delete did not block on checkout");
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const cartWith = async (code: string, email: string, variant = w.shop.B) => {
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: variant.gid, quantity: 2 }], discountCodes: [code], buyerIdentity: { email } } });
    assert.ok(cart, JSON.stringify(userErrors));
    return { token: cart.credentials.token, key: cart.credentials.key, id: cart.cart.id, applicable: cart.pricing.discountCodes.map((c) => c.applicable) };
  };
  const session = (started: { checkout: { id: string }; sessionId: string }, paymentIntent: string, paymentStatus?: "paid" | "unpaid") =>
    sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 1500, paymentIntent, paymentStatus });
  const send = async (type: string, object: unknown) => assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent(type, object))).status, 200);
  const orderOf = async (checkoutId: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkoutId))))[0];
  const brokenInvariants = async () => {
    const { readFileSync } = await import("node:fs");
    const sqlText = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
    return (await w.t.pool.query(sqlText)).rows.filter((r: Record<string, string>) => Object.values(r)[0]?.startsWith("discount_"));
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("bulkcodesdel", { flatShippingMinor: 0n });
    const data = await gql(CREATE, { d: { title: "Spring", code: "SPRING", startsAt: "2026-01-01T00:00:00Z", usageLimit: 1, customerGets: { value: { percentage: 0.25 }, items: { all: true } } } });
    discountGid = data.discountCodeBasicCreate.codeDiscountNode.id;
    discountId = discountGid.split("/").at(-1)!;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("a limit-1 code whose order waits for payment is not deleted, so it can not be added again and used twice when that payment fails", async () => {
    await add("SPRING-070");
    const a = await startCheckout(w, await cartWith("SPRING-070", "ada@example.com"));
    await send("checkout.session.completed", session(a, "pi_bulk_a", "unpaid"));
    assert.equal((await orderOf(a.checkout.id)).financialStatus, "pending");

    const refused = await del("SPRING-070");
    assert.deepEqual(refused, { job: null, userErrors: [{ field: ["ids", "0"], message: inUse("SPRING-070"), code: "INVALID" }] });
    assert.equal((await rowOf("SPRING-070")).usedCount, 1);
    // Still there, so it can not be added again; and its one use is held by A.
    assert.deepEqual((await gql(ADD, { id: discountGid, codes: codesOf("SPRING-070") })).discountRedeemCodeBulkAdd.bulkCreation.codes.nodes[0].errors.map((e: { code: string }) => e.code), ["TAKEN"]);
    assert.deepEqual((await cartWith("SPRING-070", "bea@example.com")).applicable, [false]);

    // A's payment fails: its use comes back to the one SPRING-070 there is, and C may use it once.
    await send("checkout.session.async_payment_failed", session(a, "pi_bulk_a", "unpaid"));
    assert.equal((await orderOf(a.checkout.id)).status, "cancelled");
    assert.equal((await rowOf("SPRING-070")).usedCount, 0);
    const c = await startCheckout(w, await cartWith("SPRING-070", "cy@example.com"));
    assert.equal((await rowOf("SPRING-070")).usedCount, 1);
    assert.deepEqual(await brokenInvariants(), []);

    // C's open checkout carries it now; once that checkout expires, only a cancelled order and an expired checkout are left, and the code deletes.
    assert.deepEqual((await del("SPRING-070")).userErrors.map((e: { field: string[] }) => e.field), [["ids", "0"]]);
    await w.stripe.expireSession(c.sessionId);
    await send("checkout.session.expired", session(c, "pi_bulk_c"));
    assert.equal((await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, c.checkout.id))))[0].status, "expired");
    assert.deepEqual(await del("SPRING-070"), { job: { done: true }, userErrors: [] });
    assert.equal(await rowOf("SPRING-070"), undefined);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("an open checkout's code is refused by its own index, and nothing in the call is deleted", async () => {
    await add("SPRING-072", "SPRING-073");
    await startCheckout(w, await cartWith("SPRING-072", "dee@example.com"));
    const refused = await del("SPRING-073", "SPRING-072");
    assert.deepEqual(refused, { job: null, userErrors: [{ field: ["ids", "1"], message: inUse("SPRING-072"), code: "INVALID" }] });
    assert.ok(await rowOf("SPRING-073"));
    assert.ok(await rowOf("SPRING-072"));
  });

  test("a paid order's code is refused as base refuses deleting a discount an order points at; REST answers 409 with the same refusal", async () => {
    await add("SPRING-074");
    const paid = await startCheckout(w, await cartWith("SPRING-074", "eve@example.com"));
    await send("checkout.session.completed", session(paid, "pi_bulk_paid"));
    assert.equal((await orderOf(paid.checkout.id)).financialStatus, "paid");
    assert.equal((await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, paid.checkout.id))))[0].status, "completed");
    assert.deepEqual((await del("SPRING-074")).userErrors, [{ field: ["ids", "0"], message: inUse("SPRING-074"), code: "INVALID" }]);

    const row = await rowOf("SPRING-074");
    const res = await w.admin(`/discounts/${discountId}/redeem-codes/delete`, { ids: [row.id] });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; userErrors: unknown[] };
    assert.deepEqual([body.error, body.userErrors], [inUse("SPRING-074"), [{ field: ["ids", "0"], message: inUse("SPRING-074"), code: "INVALID" }]]);
    assert.ok(await rowOf("SPRING-074"));
  });

  test("a code only an expired checkout carried deletes, through REST as through GraphQL", async () => {
    await add("SPRING-071");
    const gone = await startCheckout(w, await cartWith("SPRING-071", "fay@example.com"));
    await w.stripe.expireSession(gone.sessionId);
    await send("checkout.session.expired", session(gone, "pi_bulk_gone"));
    assert.equal((await rowOf("SPRING-071")).usedCount, 0);
    const res = await w.admin(`/discounts/${discountId}/redeem-codes/delete`, { ids: [(await rowOf("SPRING-071")).id] });
    assert.equal(res.status, 200, await res.text());
    assert.equal(await rowOf("SPRING-071"), undefined);
  });

  test("two checkouts that both priced a limit-1 bulk code race to count it: the loser is refused with 409 and the usage-limit message, never 500", async () => {
    await add("SPRING-080");
    // Other variants, so the two checkouts share no stock row: the code's row is the one place they meet.
    const one = await cartWith("SPRING-080", "gil@example.com", w.shop.A);
    const two = await cartWith("SPRING-080", "hal@example.com", w.shop.B);
    // Hold the code's row: each checkout prices the code as free, then waits at its count. Released once both wait, one counts and the other
    // hits the CHECK on cm__discount_redeem_codes.
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from base.cm__discount_redeem_codes where org_id = $1 and code = 'SPRING-080' for update", [w.shop.orgId]);
      const requests = [one, two].map((c) => requestCheckout(w, c));
      const waiting = async () => (await w.t.pool.query(`select count(*)::int n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> $1`, [(holder as unknown as { processID: number }).processID])).rows[0].n as number;
      const deadline = Date.now() + 20_000;
      while ((await waiting()) < 2) {
        assert.ok(Date.now() < deadline, "both checkouts did not reach the code's count");
        await new Promise((r) => setTimeout(r, 20));
      }
      await holder.query("commit");
      const answers = await Promise.all((await Promise.all(requests)).map(async (res) => ({ status: res.status, text: await res.text() })));
      const statuses = answers.map((a) => a.status).sort();
      assert.ok([200, 303].includes(statuses[0]), JSON.stringify(answers.map((a) => [a.status, a.text.slice(0, 200)])));
      assert.equal(statuses[1], 409, JSON.stringify(answers.map((a) => [a.status, a.text.slice(0, 200)])));
      assert.match(answers.find((a) => a.status === 409)!.text, /A discount code in your cart has reached its usage limit\./);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    assert.equal((await rowOf("SPRING-080")).usedCount, 1);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("a bulk delete that wins after pricing but before the code count refuses checkout with no holds", async () => {
    await add("SPRING-090");
    const cart = await cartWith("SPRING-090", "ivy@example.com", w.shop.A);
    assert.deepEqual(cart.applicable, [true]);
    const code = await rowOf("SPRING-090");
    assert.equal(code.usedCount, 0);
    const holds = async () => (await w.t.pool.query(
      "select id from base.cm__inventory_reservations where org_id = $1 and variant_id = $2 and status = 'active' order by id",
      [w.shop.orgId, w.shop.A.id],
    )).rows;
    const priorHolds = await holds();

    // The uncommitted delete leaves the code visible to pricing but blocks countCodeUse until commit.
    const { request } = await withTx(w.t.db, async (tx) => {
      const deleted = await deleteRedeemCodes(tx, w.shop.orgId, discountId, [code.id]);
      assert.deepEqual(deleted, { discountId, deletedCount: 1 });
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      const request = requestCheckout(w, cart);
      await waitForLockChain(rows[0].pid, 1);
      return { request };
    });
    const res = await request;
    const text = await res.text();
    assert.equal(res.status, 409, text.slice(0, 300));
    assert.match(text, /A discount code in your cart has reached its usage limit\./);
    assert.equal(await rowOf("SPRING-090"), undefined);
    assert.deepEqual(await holds(), priorHolds);
    const carrying = await w.t.db.select({ id: checkouts.id, status: checkouts.status }).from(checkouts)
      .where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id)));
    assert.deepEqual(carrying, []);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("bulk delete waits for checkout at stock and refuses the code once the checkout commits", async () => {
    await add("SPRING-090");
    const cart = await cartWith("SPRING-090", "ivy2@example.com", w.shop.A);
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      const { rows: [stock] } = await holder.query("select pg_backend_pid() as pid from base.cm__inventory_levels where org_id = $1 and variant_id = $2 for update", [w.shop.orgId, w.shop.A.id]);
      const request = requestCheckout(w, cart);
      await waitForLockChain(stock.pid, 1);
      const deleting = del("SPRING-090");
      await waitForLockChain(stock.pid, 2);
      await holder.query("commit");

      const [res, refused] = await Promise.all([request, deleting]);
      assert.ok([200, 303].includes(res.status), await res.text());
      assert.deepEqual(refused, { job: null, userErrors: [{ field: ["ids", "0"], message: inUse("SPRING-090"), code: "INVALID" }] });
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    assert.equal((await rowOf("SPRING-090")).usedCount, 1);
    const carrying = await w.t.db.select({ status: checkouts.status, codes: checkouts.discountCodes }).from(checkouts)
      .where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id)));
    assert.deepEqual(carrying, [{ status: "open", codes: ["SPRING-090"] }]);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("a late payment for an expired checkout whose code was deleted since still makes its order, as a late payment does on base", async () => {
    await add("SPRING-091");
    const late = await startCheckout(w, await cartWith("SPRING-091", "jan@example.com"));
    await w.stripe.expireSession(late.sessionId);
    await send("checkout.session.expired", session(late, "pi_bulk_late"));
    assert.deepEqual(await del("SPRING-091"), { job: { done: true }, userErrors: [] });
    await send("checkout.session.completed", session(late, "pi_bulk_late"));
    const order = await orderOf(late.checkout.id);
    assert.ok(order, "the late payment made an order");
    assert.deepEqual([order.financialStatus, order.discountMinor], ["paid", 500n]);
  });

  test("a bulk add that meets a first code being created with one of its codes waits for it, then refuses that code alone as TAKEN", async () => {
    // A discount being created with first code RACE-1 holds the shop's code lock (db/0738's trigger) until it commits. The bulk add sent
    // meanwhile must wait for it before it reads which codes are taken: had it read first, it would insert RACE-1, meet the trigger, and fail.
    let created!: () => void;
    let release!: () => void;
    const inserted = new Promise<void>((r) => (created = r));
    const gate = new Promise<void>((r) => (release = r));
    const creator = withTx(w.t.db, async (tx) => {
      await createDiscount(tx, w.shop.orgId, discountInput({ kind: "percentage", code: "RACE-1", percentOff: "10.00" }));
      created();
      await gate;
    });
    await inserted;
    const adding = gql(ADD, { id: discountGid, codes: codesOf("SPRING-091", "RACE-1") });
    const onLock = async () => (await w.t.pool.query(`select count(*)::int n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`)).rows[0].n as number;
    const deadline = Date.now() + 20_000;
    while ((await onLock()) < 1) {
      assert.ok(Date.now() < deadline, "the bulk add never waited for the shop's code lock");
      await new Promise((r) => setTimeout(r, 20));
    }
    release();
    await creator;
    const out = (await adding).discountRedeemCodeBulkAdd;
    assert.deepEqual(out.userErrors, []);
    assert.deepEqual(out.bulkCreation.codes.nodes.map((n: { code: string; errors: { code: string }[] }) => [n.code, n.errors.map((e) => e.code)]), [["SPRING-091", []], ["RACE-1", ["TAKEN"]]]);
    const holders = await w.t.pool.query(`select 'first' kind from base.cm__discount_codes where org_id = $1 and code = 'RACE-1'
      union all select 'bulk' from base.cm__discount_redeem_codes where org_id = $1 and code = 'RACE-1'`, [w.shop.orgId]);
    assert.deepEqual(holders.rows.map((r: { kind: string }) => r.kind), ["first"]);
    assert.ok(await rowOf("SPRING-091"));
  });

  test("a code with a line break at either end is refused as a line break anywhere is, not trimmed and imported", async () => {
    const out = (await gql(ADD, { id: discountGid, codes: codesOf("\nNEWLINE\n", "\rCR", "TAIL\n", "SPRING-095") })).discountRedeemCodeBulkAdd;
    assert.deepEqual(out.bulkCreation.codes.nodes.map((n: { code: string; errors: { code: string; message: string }[] }) => [n.code, n.errors.map((e) => [e.code, e.message])]), [
      ["\nNEWLINE\n", [["INVALID", "Code can't contain a line break"]]],
      ["\rCR", [["INVALID", "Code can't contain a line break"]]],
      ["TAIL\n", [["INVALID", "Code can't contain a line break"]]],
      ["SPRING-095", []],
    ]);
    assert.equal(await rowOf("NEWLINE"), undefined);
  });

  test("a quoted search may hold a space: code:\"SUMMER 2026\" finds the code SUMMER 2026", async () => {
    await add("SUMMER 2026", "SUMMER 2027");
    const find = async (query: string) => (await gql(`query($id: ID!, $q: String) { codeDiscountNode(id: $id) { codeDiscount { ... on DiscountCodeBasic { codes(first: 5, query: $q) { nodes { code } } } } } }`,
      { id: discountGid, q: query })).codeDiscountNode.codeDiscount.codes.nodes.map((n: { code: string }) => n.code);
    assert.deepEqual(await find('code:"SUMMER 2026"'), ["SUMMER 2026"]);
    assert.deepEqual(await find('"summer 202"'), ["SUMMER 2026", "SUMMER 2027"]);
    assert.deepEqual(await find("code:SUMMER"), ["SUMMER 2026", "SUMMER 2027"]);
  });
});
