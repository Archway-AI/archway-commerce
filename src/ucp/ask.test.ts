// Ask (ask_business): the answer is quoted from the asking shop's own policies and from no other shop's, policy HTML never reaches the answer as markup,
// and the ids a question names open only what the storefront would open.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { collections, shopPolicies } from "../db/schema.ts";
import { askBusiness, plainOf } from "./ask.ts";
import type { AskDeps } from "./ask.ts";
import { cartGid, writeCart } from "../cart/cart.ts";

type Json = any;

describe("ask_business", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let a: Awaited<ReturnType<typeof seedShop>>;
  let b: Awaited<ReturnType<typeof seedShop>>;
  const deps = (s: { orgId: string; ctx: AskDeps["ctx"] }): AskDeps => ({ db: t.db, orgId: s.orgId, storefrontUrl: "https://shop.example", publicUrl: "https://shop.example", checkoutOrigin: "https://shop.example", ctx: s.ctx });
  const policy = (orgId: string, kind: "refund" | "shipping", legacyId: bigint, html: string) =>
    t.db.insert(shopPolicies).values({ orgId, kind, legacyId, title: kind === "refund" ? "Refund policy" : "Shipping policy", handle: `${kind}-policy`, bodyHtml: html });

  before(async () => {
    t = await testDatabase("ask");
    a = await seedShop(t.db);
    b = await seedShop(t.db);
    await policy(a.orgId, "refund", 1n, "<h1>Returns</h1><p>Shop A takes returns within <b>14 days</b>. Items must be unused.</p><script>alert('xss')</script><p>Refunds go to the original card.</p>");
    await policy(b.orgId, "refund", 2n, "<p>Shop B takes returns within 90 days. Secret-B-marker.</p>");
    await policy(b.orgId, "shipping", 3n, "<p>Shop B ships worldwide.</p>");
  });
  after(async () => { await t.drop(); });

  test("plainOf turns policy HTML into text: tags and scripts go, entities are decoded", () => {
    assert.equal(plainOf("<p>Fish &amp; chips</p><script>alert(1)</script><style>p{}</style><p>a&nbsp;b &lt;i&gt;</p>"), "Fish & chips\na b <i>");
  });

  test("the answer quotes the asking shop's own policy and links to it", async () => {
    const r: Json = await askBusiness(deps(a), { ask: { query: "What is the return policy?" } });
    assert.match(r.answer.plain, /14 days/);
    assert.doesNotMatch(r.answer.plain, /<|alert|Secret-B-marker|90 days/);
    assert.deepEqual(r.links.map((l: Json) => l.type), ["refund_policy"]);
    assert.equal(r.links[0].url, "https://shop.example/policies/refund-policy");
  });

  test("another shop's policy is never used: shop A has no shipping policy, shop B does", async () => {
    const r: Json = await askBusiness(deps(a), { ask: { query: "Do you ship worldwide?" } });
    assert.doesNotMatch(r.answer.plain, /Shop B/);
    assert.match(r.answer.plain, /no information/);
    assert.equal(r.links, undefined);
    const rb: Json = await askBusiness(deps(b), { ask: { query: "Do you ship worldwide?" } });
    assert.match(rb.answer.plain, /Shop B ships worldwide/);
  });

  test("a question that asks for an action changes nothing and says so", async () => {
    const r: Json = await askBusiness(deps(a), { ask: { query: "Please cancel my order and refund me" } });
    assert.ok(r.messages.some((m: Json) => m.code === "operation_not_performed"));
    assert.match(r.answer.plain, /did not change anything/);
  });

  test("Ask returns Shopify links for Archway resources and rejects unknown namespaces", async () => {
    await t.db.insert(collections).values({ orgId: a.orgId, id: randomUUIDv7(), legacyId: 42n, title: "Featured", handle: "featured" });
    const ids = ["gid://archway/Product/100", a.A.gid.replace("shopify", "archway"), "gid://archway/Collection/42", "gid://other/Product/100"];
    const result: Json = await askBusiness(deps(a), { ask: { query: "", ids } });
    assert.deepEqual(result.links.map((l: Json) => l.id), ["gid://shopify/Product/100", a.A.gid, "gid://shopify/Collection/42"]);
    assert.deepEqual(result.messages.map((m: Json) => m.code), ["unsupported_id"]);
  });

  test("a cart id opens only with its own key, and never gets a link", async () => {
    const made = await writeCart(a.ctx, { kind: "create", input: { lines: [{ merchandiseId: a.A.gid, quantity: 1 }] } });
    assert.ok(made.cart, JSON.stringify(made.userErrors));
    const id = cartGid(made.cart.credentials);
    const ok: Json = await askBusiness(deps(a), { ask: { query: "returns?", ids: [id] } });
    assert.equal(ok.messages?.some((m: Json) => m.code === "not_found"), undefined);
    assert.equal(ok.links.some((l: Json) => l.id === id), false);
    const native: Json = await askBusiness(deps(a), { ask: { query: "returns?", ids: [id.replace("shopify", "archway")] } });
    assert.deepEqual(native, ok);
    const wrong: Json = await askBusiness(deps(a), { ask: { query: "returns?", ids: [`gid://shopify/Cart/${made.cart.cart.token}?key=wrong`] } });
    assert.ok(wrong.messages.some((m: Json) => m.code === "not_found"));
    const other: Json = await askBusiness(deps(b), { ask: { query: "returns?", ids: [id] } });
    assert.ok(other.messages.some((m: Json) => m.code === "not_found"), "shop B cannot open shop A's cart");
  });

  test("bad input is an invalid-params error, not a guess", async () => {
    await assert.rejects(askBusiness(deps(a), { ask: { query: 5 } }), /ask.query/);
    await assert.rejects(askBusiness(deps(a), {}), /ask is required/);
    await assert.rejects(askBusiness(deps(a), { ask: { query: "x".repeat(10_001) } }), /at most 10000/);
    await assert.rejects(askBusiness(deps(a), { ask: { query: "x", ids: "p" } }), /ids/);
    await assert.rejects(askBusiness(deps(a), { ask: { query: "x", conversation: {} } }), /conversation/);
  });
});
