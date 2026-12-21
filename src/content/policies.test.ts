// Settings > Policies: shopPolicyUpdate's contract on PUT /policies (cm.policy.set), the admin read, removing a policy, and what the Storefront API shows.
import assert from "node:assert/strict";
import { MAX_RICH_TEXT_CHARS } from "../admin/sanitize.ts";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

const SEED_SCRIPT = new URL("../../scripts/seed-mockshop.ts", import.meta.url).pathname;

describe("Settings > Policies", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("set1policies"); });
  after(async () => { await s.dropAll(); });
  const queued = async () => (await s.t_pool_rows("select payload from base.cm__outbox where org_id = $1 and topic = 'shop/update' and payload ? 'policy' order by created_at", [s.orgId])).map((r) => r.payload);
  const readSubscription = async () => {
    const response = await s.gql("{ shop { subscriptionPolicy { __typename id title handle body url } } }");
    assert.equal(response.errors, undefined);
    return response.data.shop.subscriptionPolicy;
  };

  test("an unconfigured subscription policy is null on Storefront and absent in admin, including after removal", async () => {
    assert.equal(await readSubscription(), null);
    assert.equal((await s.ok("GET", "/policies")).policies.some((p: { kind: string }) => p.kind === "subscription"), false);
    await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: "<p>Custom.</p>" });
    assert.equal((await readSubscription())?.body, "<p>Custom.</p>");
    await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: "" });
    assert.equal(await readSubscription(), null);
    assert.equal((await s.ok("GET", "/policies")).policies.some((p: { kind: string }) => p.kind === "subscription"), false);
  });

  test("an m1/v1-seeded shop with a legacy subscription row reads id null as on m1/v1, and re-seeding removes the stale row but keeps a merchant-written one", async (ctx) => {
    // The seed removes the subscription row only when its body is the snapshot's, which is what an m1/v1 seed stored.
    const snapshotPath = process.env.MOCKSHOP_SNAPSHOT;
    const snapshotBody = snapshotPath ? JSON.parse(readFileSync(snapshotPath, "utf8")).shop?.policies?.subscription?.body : undefined;
    if (typeof snapshotBody !== "string") return ctx.skip("Set MOCKSHOP_SNAPSHOT to a snapshot that has a subscription policy");
    // Reproduces the row m1/v1's seed-mockshop.ts wrote for mock.shop's null-ID subscription policy.
    const { rows: [alloc] } = await s.pool.query<{ id: string }>(
      `update base.cm__shop_counters set next_legacy_id = next_legacy_id + 1 where org_id = $1 returning (next_legacy_id - 1)::text as id`,
      [s.orgId],
    );
    await s.pool.query(
      `insert into base.cm__shop_policies (org_id, kind, legacy_id, title, handle, body_html)
       values ($1, 'subscription', $2::bigint, 'Purchase Options Cancellation Policy', 'subscription-policy', $3)
       on conflict (org_id, kind) do update set legacy_id = excluded.legacy_id, title = excluded.title, handle = excluded.handle, body_html = excluded.body_html`,
      [s.orgId, alloc.id, snapshotBody],
    );
    const legacy = await readSubscription();
    assert.ok(legacy);
    assert.equal(legacy.__typename, "ShopPolicyWithDefault");
    assert.equal(legacy.id, null);
    assert.equal(legacy.handle, "subscription-policy");
    assert.equal(legacy.body, snapshotBody);
    const adminLegacy = (await s.ok("GET", "/policies")).policies.find((p: { kind: string }) => p.kind === "subscription");
    assert.equal(adminLegacy.id, null);

    // Re-running the seeder against an m1/v1-seeded database must not leave the stale legacy row behind.
    execFileSync(process.execPath, [SEED_SCRIPT], { env: { ...process.env, DATABASE_URL: s.url }, stdio: "pipe" });
    assert.equal(await readSubscription(), null);
    assert.equal((await s.ok("GET", "/policies")).policies.some((p: { kind: string }) => p.kind === "subscription"), false);

    // A subscription policy a merchant wrote is not the snapshot's, so a reseed keeps it.
    await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: "<p>Merchant subscription policy.</p>" });
    execFileSync(process.execPath, [SEED_SCRIPT], { env: { ...process.env, DATABASE_URL: s.url }, stdio: "pipe" });
    assert.equal((await readSubscription())?.body, "<p>Merchant subscription policy.</p>");
  });

  test("a saved subscription policy reads back in admin and Storefront with null ID as on m1/v1", async () => {
    const { shopPolicy } = await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: "<p>First.</p>" });
    assert.equal(shopPolicy.id, null);
    const body = "<p><strong>Updated.</strong></p>";
    await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body });
    const saved = await readSubscription();
    assert.equal(saved.id, null);
    assert.equal(saved.body, body);
    const admin = (await s.ok("GET", "/policies")).policies.find((p: { kind: string }) => p.kind === "subscription");
    assert.equal(admin.id, null);
    assert.equal(admin.bodyHtml, body);
    await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: "" });
  });

  test("the subscription policy accepts 64 KB of UTF-8 HTML and rejects one extra byte without changing it; ordinary policies take the rich-text cap", async () => {
    const body = "é".repeat(32 * 1024);
    await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body });
    const response = await s.admin("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: body + "x" });
    assert.equal(response.status, 400);
    assert.match(JSON.stringify(response.json), /at most 65536 bytes/);
    assert.deepEqual(response.json.userErrors[0].field, ["body"]);
    assert.equal((await readSubscription()).body, body);
    await s.ok("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: "" });

    // Ordinary policies accepted > 64 KB on m1/v1 (max 200,000 UTF-16 code units); they now take the rich-text cap of every other
    // admin-authored body (262,144), so every input m1/v1 accepted is still accepted.
    const largeOrdinary = "a".repeat(200_000);
    const savedOrdinary = await s.ok("PUT", "/policies", { type: "PRIVACY_POLICY", body: largeOrdinary });
    assert.equal(savedOrdinary.shopPolicy.body.length, 200_000);
    const tooLargeOrdinary = await s.admin("PUT", "/policies", { type: "PRIVACY_POLICY", body: "a".repeat(MAX_RICH_TEXT_CHARS + 1) });
    assert.equal(tooLargeOrdinary.status, 400);
  });

  test("a write answers in shopPolicyUpdate's shape: the policy, and an empty userErrors", async () => {
    const res = await s.ok("PUT", "/policies", { type: "PRIVACY_POLICY", body: "<p>We keep little.</p>" });
    assert.deepEqual(res.userErrors, []);
    assert.equal(res.shopPolicy.type, "PRIVACY_POLICY");
    assert.match(res.shopPolicy.title, /^privacy policy$/i);
    assert.equal(res.shopPolicy.body, "<p>We keep little.</p>");
    assert.match(res.shopPolicy.id, /^gid:\/\/shopify\/ShopPolicy\/\d+$/);
  });

  test("the admin read names each policy by its Shopify type, with its gid", async () => {
    const { policies } = await s.ok("GET", "/policies");
    const privacy = policies.find((p: { kind: string }) => p.kind === "privacy");
    assert.equal(privacy.type, "PRIVACY_POLICY");
    assert.match(privacy.id, /^gid:\/\/shopify\/ShopPolicy\/\d+$/);
    assert.equal(privacy.bodyHtml, "<p>We keep little.</p>");
  });

  test("an empty body removes the policy: the storefront stops showing it, one event says so, and removing it again changes nothing", async () => {
    await s.ok("PUT", "/policies", { type: "SHIPPING_POLICY", body: "<p>Ships in 2 days.</p>" });
    assert.equal((await s.gql("{ shop { shippingPolicy { body } } }")).data.shop.shippingPolicy.body, "<p>Ships in 2 days.</p>");
    const count = (await queued()).length;
    const gone = await s.ok("PUT", "/policies", { type: "SHIPPING_POLICY", body: "" });
    assert.equal(gone.unchanged, false);
    assert.equal(gone.shopPolicy, null);
    assert.deepEqual(gone.userErrors, []);
    assert.equal((await s.gql("{ shop { shippingPolicy { body } } }")).data.shop.shippingPolicy, null);
    const events = await queued();
    assert.equal(events.length, count + 1);
    assert.deepEqual([events.at(-1).policy, events.at(-1).deleted], ["shipping", true]);
    const again = await s.ok("PUT", "/policies", { type: "SHIPPING_POLICY", body: "" });
    assert.equal(again.unchanged, true);
    assert.equal((await queued()).length, count + 1);
    assert.equal((await s.ok("GET", "/policies")).policies.some((p: { kind: string }) => p.kind === "shipping"), false);
  });

  test("a policy written again after removal comes back, and a bad type or a non-text body is refused", async () => {
    const back = await s.ok("PUT", "/policies", { type: "SHIPPING_POLICY", body: "<p>Back.</p>" });
    assert.equal(back.shopPolicy.body, "<p>Back.</p>");
    for (const body of [{ type: "NOPE", body: "x" }, { type: "REFUND_POLICY", body: 7 }, { type: "REFUND_POLICY" }]) {
      const res = await s.admin("PUT", "/policies", body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test("a policy body is sanitized like a page body, and saving the same body again changes nothing", async () => {
    const body = `<p>Notice</p><img src=x onerror=alert(1)><script>alert(2)</script><a href="javascript:alert(3)">x</a>`;
    const first = await s.ok("PUT", "/policies", { type: "LEGAL_NOTICE", body });
    assert.equal(first.shopPolicy.body, "<p>Notice</p><a>x</a>");
    const [row] = await s.t_pool_rows("select body_html, version from base.cm__shop_policies where org_id = $1 and kind = 'legal_notice'", [s.orgId]);
    assert.deepEqual(row, { body_html: "<p>Notice</p><a>x</a>", version: 1 });
    const again = await s.ok("PUT", "/policies", { type: "LEGAL_NOTICE", body });
    assert.equal(again.shopPolicy.body, "<p>Notice</p><a>x</a>");
    assert.equal((await s.t_pool_rows("select version from base.cm__shop_policies where org_id = $1 and kind = 'legal_notice'", [s.orgId]))[0].version, 1);
  });
});
