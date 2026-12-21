// The admin API tests cover order timeline comments, staff preferences,
// minting and revoking keys, article update and delete, and a variant's cost per item. Every write is a governed action, so each test also checks
// who was asked, what the ledger kept, and the outbox row.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { articles, blogs, govKeys, govReceipts, govRequests, outbox, orderComments, variants } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const NEW_ACTIONS = ["cm.key.mint", "cm.key.revoke", "cm.article.update", "cm.article.delete", "cm.order.comment_add", "cm.staff_preference.set", "cm.staff_preference.delete"] as const;

describe("Admin API endpoints", () => {
  test("every new action is registered, moves no money and has an executor; keys and article deletes wait for a person", () => {
    const executors = buildExecutors({});
    for (const name of NEW_ACTIONS as readonly ActionName[]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(typeof executors[name], "function", name);
    }
    for (const n of ["cm.key.mint", "cm.key.revoke", "cm.article.delete"] as const) assert.equal(DEFAULT_RULES[n].level, 1, n);
    for (const n of ["cm.article.update", "cm.order.comment_add", "cm.staff_preference.set", "cm.staff_preference.delete"] as const) assert.equal(DEFAULT_RULES[n].level, 2, n);
  });

  describe("through the real app", () => {
    let w: OrderWorld;
    let staffKey: string;
    let staffId: string;
    let agentKey: string;
    const topics = async (topic: string) => (await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, topic)))).map((r) => r.payload as Record<string, unknown>);

    before(async () => {
      w = await orderWorld("aux2");
      const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
      staffKey = staff.key; staffId = staff.id;
      agentKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    });
    after(async () => { await w.done(); });

    describe("order timeline comments", () => {
      test("a comment carries the signed-in person's name and a time, lists oldest first, and queues orders/comment_added without the message", async () => {
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const made = await w.admin("POST", `/orders/${order.number}/comments`, { message: "Called the customer, will reship." }, staffKey);
        assert.equal(made.status, 201, JSON.stringify(made.json));
        // One comment writer (src/orders/timeline.ts): it answers { comment } with the author's display name.
        assert.deepEqual([made.json.comment.author, made.json.comment.message], ["Sam Staff", "Called the customer, will reship."]);
        assert.ok(!Number.isNaN(Date.parse(made.json.comment.createdAt)));
        await w.ok("POST", `/orders/${order.id}/comments`, { message: "Second" }, 201);
        const list = await w.admin("GET", `/orders/${order.number}/comments?first=1`);
        assert.deepEqual(list.json.comments.map((c: { message: string }) => c.message), ["Called the customer, will reship."]);
        assert.equal(list.json.pageInfo.hasNextPage, true);
        const next = await w.admin("GET", `/orders/${order.number}/comments?first=1&after=${list.json.pageInfo.nextCursor}`);
        assert.deepEqual(next.json.comments.map((c: { message: string; author: { name: string } }) => [c.message, c.author.name]), [["Second", "test owner"]]);
        const queued = await topics("orders/comment_added");
        assert.ok(queued.some((p) => p.comment_id === made.json.comment.id));
        assert.ok(!JSON.stringify(queued).includes("Called the customer"));
      });

      test("the author cannot be chosen in the body, an empty or oversized message is refused, and an unknown order is a 404", async () => {
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const named = await w.admin("POST", `/orders/${order.number}/comments`, { message: "x", author: { name: "Mallory" } }, staffKey);
        assert.equal(named.json.comment.author, "Sam Staff");
        assert.equal((await w.admin("POST", `/orders/${order.number}/comments`, { message: "   " }, staffKey)).status, 400);
        assert.equal((await w.admin("POST", `/orders/${order.number}/comments`, { message: "y".repeat(5001) }, staffKey)).status, 400);
        assert.equal((await w.admin("POST", `/orders/999999/comments`, { message: "x" }, staffKey)).status, 404);
        assert.equal((await w.t.db.select().from(orderComments).where(eq(orderComments.orderId, order.id))).length, 1);
      });

      test("a call with no key is refused", async () => {
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        assert.equal((await w.admin("GET", `/orders/${order.number}/comments`, undefined, null)).status, 401);
        assert.equal((await w.admin("POST", `/orders/${order.number}/comments`, { message: "x" }, null)).status, 401);
      });
    });

    describe("staff preferences (saved views)", () => {
      const view = { name: "Unfulfilled", filters: { fulfillment: "unfulfilled" } };
      test("a person sets, reads, versions and removes their own preference; another person sees none of it", async () => {
        const set = await w.admin("PUT", "/preferences/views.orders", { value: [view] }, staffKey);
        assert.equal(set.status, 200, JSON.stringify(set.json));
        assert.deepEqual([set.json.key, set.json.version, set.json.value], ["views.orders", 1, [view]]);
        assert.equal((await w.admin("PUT", "/preferences/views.orders", { value: [], expectedVersion: 7 }, staffKey)).status, 409);
        const again = await w.admin("PUT", "/preferences/views.orders", { value: [view, { name: "Two" }], expectedVersion: 1 }, staffKey);
        assert.equal(again.json.version, 2);
        // The owner has their own store; the staff member's key and the agent acting for them share one principal.
        assert.equal((await w.admin("GET", "/preferences/views.orders")).status, 404);
        assert.equal((await w.admin("GET", "/preferences/views.orders", undefined, agentKey)).json.version, 2);
        assert.deepEqual((await w.admin("GET", "/preferences", undefined, staffKey)).json.preferences.map((p: { key: string }) => p.key), ["views.orders"]);
        assert.equal((await w.admin("DELETE", "/preferences/views.orders", undefined, staffKey)).status, 200);
        assert.equal((await w.admin("GET", "/preferences/views.orders", undefined, staffKey)).status, 404);
        assert.equal((await topics("staff_preferences/set")).length >= 2 && (await topics("staff_preferences/delete")).length >= 1, true);
      });

      test("a bad key or a missing or oversized value is a 400", async () => {
        assert.equal((await w.admin("PUT", "/preferences/Bad Key", { value: 1 }, staffKey)).status, 400);
        assert.equal((await w.admin("PUT", "/preferences/views.x", {}, staffKey)).status, 400);
        assert.equal((await w.admin("PUT", "/preferences/views.x", { value: "z".repeat(70_000) }, staffKey)).status, 400);
      });
    });

    describe("keys: mint and revoke", () => {
      test("an owner mints a staff key: the secret is in the answer once, works at once, and is in no stored row", async () => {
        const res = await w.admin("POST", "/keys", { kind: "person", role: "staff", display: "Night shift" });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const secret = res.json.key as string;
        assert.match(secret, /^cmk_[A-Za-z0-9_-]{43}$/);
        assert.equal((await w.admin("GET", "/preferences", undefined, secret)).status, 200, "the new key authenticates");
        const stored = JSON.stringify([
          await w.t.db.select().from(govRequests).where(eq(govRequests.orgId, w.shop.orgId)),
          await w.t.db.select().from(govReceipts).where(eq(govReceipts.orgId, w.shop.orgId)),
          await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)),
        ]);
        assert.ok(!stored.includes(secret), "the ledger and outbox never hold the secret");
        assert.ok(stored.includes(res.json.id));
        const listed = (await w.admin("GET", "/keys")).json.keys.find((k: { id: string }) => k.id === res.json.id);
        assert.deepEqual([listed.display, listed.role, listed.status], ["Night shift", "staff", "active"]);
        assert.ok(!JSON.stringify(await w.admin("GET", "/keys")).includes(secret), "the directory never shows it");
        assert.equal((await topics("keys/mint")).some((p) => p.key_id === res.json.id && !JSON.stringify(p).includes(secret)), true);
      });

      test("an agent key needs a person it acts for; a bad body is a 400 naming the field", async () => {
        const good = await w.admin("POST", "/keys", { kind: "agent", display: "Report bot", onBehalfOf: staffId });
        assert.equal(good.status, 201, JSON.stringify(good.json));
        for (const body of [{ kind: "agent", display: "x" }, { kind: "agent", display: "x", onBehalfOf: "nope" }, { kind: "person", display: "x" }, { kind: "robot", display: "x" },
          { kind: "person", role: "staff", display: "" }, { kind: "person", role: "staff", display: "x", expiresAt: "2001-01-01T00:00:00Z" }, { kind: "person", role: "staff", display: "x", extra: 1 }]) {
          assert.equal((await w.admin("POST", "/keys", body)).status, 400, JSON.stringify(body));
        }
      });

      test("only an owner: staff and agent keys are refused, and nothing is stored", async () => {
        const before = (await w.t.db.select().from(govKeys).where(eq(govKeys.orgId, w.shop.orgId))).length;
        for (const token of [staffKey, agentKey]) {
          assert.equal((await w.admin("POST", "/keys", { kind: "person", role: "owner", display: "Sneaky" }, token)).status, 403);
        }
        assert.equal((await w.t.db.select().from(govKeys).where(eq(govKeys.orgId, w.shop.orgId))).length, before);
      });

      test("revoke ends the key and the agents acting for it at once, is repeatable, and refuses a person's own key", async () => {
        const person = await w.ok("POST", "/keys", { kind: "person", role: "staff", display: "Leaver" }, 201);
        const agent = await w.ok("POST", "/keys", { kind: "agent", display: "Leaver's bot", onBehalfOf: person.id }, 201);
        const gone = await w.admin("POST", `/keys/${person.id}/revoke`, {});
        assert.deepEqual([gone.status, gone.json.revoked], [200, 2], JSON.stringify(gone.json));
        for (const key of [person.key, agent.key]) assert.equal((await w.admin("GET", "/preferences", undefined, key)).status, 401);
        assert.equal((await w.admin("POST", `/keys/${person.id}/revoke`, {})).json.revoked, 0);
        const rows = await w.t.db.select().from(govKeys).where(and(eq(govKeys.orgId, w.shop.orgId), eq(govKeys.id, agent.id)));
        assert.ok(rows[0].revokedAt);
        assert.equal((await w.admin("POST", `/keys/${person.id}/revoke`, {}, staffKey)).status, 403);
        const [owner] = await w.t.db.select().from(govKeys).where(and(eq(govKeys.orgId, w.shop.orgId), eq(govKeys.role, "owner"), eq(govKeys.display, "test owner")));
        assert.equal((await w.admin("POST", `/keys/${owner.id}/revoke`, {})).status, 409, "an owner cannot lock themselves out");
        assert.equal((await w.admin("POST", `/keys/00000000-0000-4000-8000-000000000000/revoke`, {})).status, 404);
        assert.ok((await topics("keys/revoke")).some((p) => p.key_id === person.id && p.revoked === 2));
      });
    });

    describe("articles: update and delete", () => {
      let articleId: string;
      before(async () => {
        const blog = await w.ok("POST", "/blogs", { title: "News" }, 201);
        const made = await w.ok("POST", "/articles", { blogId: blog.id, title: "Hello", body: "<p>one</p>", summary: "s", author: { name: "Ann" }, isPublished: true }, 201);
        articleId = made.id;
      });

      test("an update changes only the named fields, bumps the version and queues articles/update; a stale version is a 409", async () => {
        const res = await w.admin("PATCH", `/articles/${articleId}`, { expectedVersion: 1, title: "Hello again", summary: "new summary", seo: { title: "SEO" } });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.version, 2);
        const [row] = await w.t.db.select().from(articles).where(eq(articles.id, articleId));
        assert.deepEqual([row.title, row.excerpt, row.contentHtml, row.authorName, row.seoTitle, row.handle], ["Hello again", "new summary", "<p>one</p>", "Ann", "SEO", "hello"]);
        assert.equal((await w.admin("PATCH", `/articles/${articleId}`, { expectedVersion: 1, title: "stale" })).status, 409);
        assert.ok((await topics("articles/update")).length >= 1);
      });

      test("unpublish and publish move the publish date; bad fields are 400s; an unknown article is a 404", async () => {
        await w.ok("PATCH", `/articles/${articleId}`, { expectedVersion: 2, isPublished: false });
        assert.equal((await w.t.db.select().from(articles).where(eq(articles.id, articleId)))[0].publishedAt, null);
        await w.ok("PATCH", `/articles/${articleId}`, { expectedVersion: 3, isPublished: true, publishDate: "2030-01-01T00:00:00Z" });
        assert.equal((await w.t.db.select().from(articles).where(eq(articles.id, articleId)))[0].publishedAt?.getUTCFullYear(), 2030);
        for (const body of [{ expectedVersion: 4, nope: 1 }, { expectedVersion: 4, handle: "Not A Handle" }, { expectedVersion: 4, publishDate: "tomorrow" }, { expectedVersion: 4 }]) {
          assert.equal((await w.admin("PATCH", `/articles/${articleId}`, body)).status, 400, JSON.stringify(body));
        }
        assert.equal((await w.admin("PATCH", `/articles/00000000-0000-4000-8000-000000000000`, { expectedVersion: 1, title: "x" })).status, 404);
      });

      test("delete removes the article, queues articles/delete, and waits for a person when an agent asks", async () => {
        const [{ id: blogId }] = await w.t.db.select({ id: blogs.id }).from(blogs).where(eq(blogs.orgId, w.shop.orgId));
        const victim = await w.ok("POST", "/articles", { blogId, title: "Doomed", body: "x", summary: "", author: { name: "A" } }, 201);
        const asked = await w.admin("DELETE", `/articles/${victim.id}`, { expectedVersion: 1 }, agentKey);
        assert.equal(asked.status, 202, JSON.stringify(asked.json));
        assert.equal((await w.t.db.select().from(articles).where(eq(articles.id, victim.id))).length, 1, "nothing is deleted until a person approves");
        assert.equal((await w.admin("DELETE", `/articles/${victim.id}`, { expectedVersion: 9 })).status, 409);
        assert.equal((await w.admin("DELETE", `/articles/${victim.id}`, { expectedVersion: 1 })).status, 200);
        assert.equal((await w.t.db.select().from(articles).where(eq(articles.id, victim.id))).length, 0);
        assert.equal((await w.admin("GET", `/articles/${victim.id}`)).status, 404);
        assert.ok((await topics("articles/delete")).some((p) => p.title === "Doomed"));
      });
    });

    describe("product cost per item", () => {
      test("cost is stored in minor units, read back as text, cleared with null, and weight and sell-when-out-of-stock round-trip with it", async () => {
        const v = w.shop.A;
        const [row] = await w.t.db.select().from(variants).where(eq(variants.id, v.id));
        const patched = await w.admin("PATCH", `/variants/${v.id}`, { expectedVersion: row.version, costMinor: 1250, weightGrams: 340, inventoryPolicy: "continue" });
        assert.equal(patched.status, 200, JSON.stringify(patched.json));
        const product = (await w.admin("GET", `/products/${row.productId}`)).json;
        const got = product.variants.find((x: { id: string }) => x.id === v.id);
        assert.deepEqual([got.costMinor, got.weightGrams, got.inventoryPolicy], ["1250", 340, "continue"]);
        assert.equal((await w.admin("PATCH", `/variants/${v.id}`, { expectedVersion: patched.json.version, costMinor: -1 })).status, 400);
        await w.ok("PATCH", `/variants/${v.id}`, { expectedVersion: patched.json.version, costMinor: null });
        assert.equal((await w.admin("GET", `/products/${row.productId}`)).json.variants.find((x: { id: string }) => x.id === v.id).costMinor, null);
      });
    });

    describe("draft orders in Shopify's DraftOrderInput shape", () => {
      test("lineItems with a variant, a custom item, a shipping line and a fixed discount make a draft with the right total", async () => {
        const res = await w.admin("POST", "/draft-orders", {
          email: "buyer@example.com", note: "Phone order", tags: ["phone"],
          lineItems: [{ variantId: w.shop.B.id, quantity: 2 }, { title: "Gift wrap", originalUnitPrice: "3.50", quantity: 1, requiresShipping: false }],
          shippingLine: { title: "Courier", price: "4.00" }, appliedDiscount: { value: "1.00", valueType: "FIXED_AMOUNT" },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const draft = (await w.admin("GET", `/draft-orders/${res.json.draftOrder.id}`)).json;
        const d = draft.draftOrder ?? draft;
        assert.equal(d.email, "buyer@example.com");
        assert.deepEqual(d.lines.map((l: { title: string; quantity: number }) => [l.quantity, l.title]).slice(1), [[1, "Gift wrap"]]);
        const t = d.totals;
        assert.deepEqual([t.discountMinor, t.shippingMinor], ["100", "400"]);
        assert.equal(BigInt(t.totalMinor), BigInt(t.subtotalMinor) - 100n + 400n + BigInt(t.taxMinor));
        assert.equal(BigInt(t.subtotalMinor) - BigInt(d.lines[0].unitPriceMinor) * 2n, 350n, "the custom line costs 3.50");
      });

      test("an unsupported Shopify field, a percentage discount and a malformed price are refused by name", async () => {
        const base = { lineItems: [{ variantId: w.shop.B.id, quantity: 1 }] };
        for (const [extra, word] of [[{ paymentTerms: {} }, "paymentTerms"], [{ appliedDiscount: { value: 10, valueType: "PERCENTAGE" } }, "FIXED_AMOUNT"], [{ shippingLine: { title: "x", price: "12,5" } }, "shippingLine.price"]] as const) {
          const res = await w.admin("POST", "/draft-orders", { ...base, ...extra });
          assert.equal(res.status, 400, JSON.stringify(extra));
          assert.match(JSON.stringify(res.json), new RegExp(word));
        }
        assert.equal((await w.admin("POST", "/draft-orders", { ...base, lines: [] })).status, 400);
        assert.equal((await w.admin("POST", "/draft-orders", { lineItems: [] })).status, 400);
      });

      test("the engine's own body still works", async () => {
        assert.equal((await w.admin("POST", "/draft-orders", { lines: [{ variantId: w.shop.B.id, quantity: 1 }] })).status, 201);
      });
    });

    describe("the lists the admin screens read", () => {
      test("the orders list carries the item total and the customer's name, and filters by status, fulfilment and tag", async () => {
        const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { email: "named@example.com" });
        await w.t.pool.query("update base.cm__customers set first_name = 'Ada', last_name = 'Lovelace' where org_id = $1 and id = $2", [w.shop.orgId, order.customerId]);
        const list = (await w.admin("GET", "/orders?limit=100&status=open&fulfillment_status=unfulfilled")).json.orders as { number: number; itemCount: number; customerName: string | null }[];
        const row = list.find((o) => o.number === order.number)!;
        assert.deepEqual([row.itemCount, row.customerName], [3, "Ada Lovelace"]);
        assert.equal(((await w.admin("GET", "/orders?status=closed")).json.orders as unknown[]).length, 0);
      });

      test("the products list says how many are on hand per variant, and the collections list counts products and tells manual from smart", async () => {
        const list = (await w.admin("GET", "/products")).json.products as { variants: { id: string; onHand: number | null }[] }[];
        const variant = list.flatMap((p) => p.variants).find((v) => v.id === w.shop.B.id)!;
        assert.equal(typeof variant.onHand, "number");
        const made = await w.ok("POST", "/collections", { title: "Sale items", handle: "sale-items" }, 201);
        const id = made.id ?? made.collection?.id;
        const product = (await w.admin("GET", "/products")).json.products[0];
        await w.ok("PUT", `/collections/${id}/products/${product.id}`, { expectedVersion: 1 });
        const gotRes = await w.admin("GET", "/collections"); assert.equal(gotRes.status, 200, JSON.stringify(gotRes.json));
        const got = gotRes.json.collections as { id: string; title: string; kind: string; productsCount: number }[];
        const row = got.find((c) => c.id === id)!;
        assert.deepEqual([row.title, row.kind, row.productsCount], ["Sale items", "manual", 1]);
      });
    });
  });
});
