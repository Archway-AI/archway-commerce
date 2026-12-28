// Digital downloads end to end (db/0890): a file attached to a variant, a paid order that is granted signed links, the download cap under concurrency,
// revocation by cancel, refund and staff, expiry, tampered links, another shop's links, and forced row-level security with two shops in one database.
// Real checkout, Stripe webhook and Admin API (FakeStripe), Postgres, the in-memory private storage.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { seedShop } from "../checkout/test-support.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { orderStatusRoutes } from "../customer/status.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { SECRET } from "../customer/test-support.ts";
import { withTx } from "../db/client.ts";
import { grantAppRole, isPolicyViolation, restrictedConnection } from "../db/rls-test-support.ts";
import { digitalAssets, digitalDownloadGrants, orders, variants } from "../db/schema.ts";
import { orderWorld, ADMIN_TOKEN } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { memoryStorage } from "../storage/memory.ts";
import { digitalDownloadRoutes } from "./routes.ts";
import { claimDownload, downloadUrl, grantSignature, listGrants } from "./store.ts";

const denied = (error: unknown) => isPolicyViolation(error) || isPolicyViolation((error as Error).cause);
const FILE = Buffer.from("PK-pretend-this-is-the-ebook\n".repeat(20));
const PUBLIC_URL = "http://archway.test";

describe("digital downloads", () => {
  let w: OrderWorld;
  let app: Hono;
  const storage = memoryStorage();
  let paid = 0;

  before(async () => {
    w = await orderWorld("digitaldl");
    app = new Hono();
    app.route("/", checkoutRoutes(w.db, { ...w.checkout, statusLinkSecret: SECRET, publicUrl: PUBLIC_URL }));
    app.route("/", adminRoutes(w.db, { runtime: w.runtime, checkout: w.checkout, mediaStorage: storage, digital: { secret: SECRET, publicUrl: PUBLIC_URL } }, w.email));
    app.route("/", digitalDownloadRoutes(w.db, () => ({ secret: SECRET, publicUrl: PUBLIC_URL }), () => storage));
    app.route("/", orderStatusRoutes(w.db, w.c.deps));
  });
  after(async () => { await w.done(); });

  const admin = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const attach = (variantId: string, extra: Record<string, unknown> = {}) =>
    admin("POST", `/variants/${variantId}/digital-assets`, { filename: "../../etc/My Book.pdf", contentType: "application/pdf", dataBase64: FILE.toString("base64"), ...extra });

  /** A fresh variant (own product-less clone of variant B's product) so each test owns its asset. */
  async function digitalVariant(extra: Record<string, unknown> = {}) {
    const [b] = await w.db.select().from(variants).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, w.shop.B.id)));
    const id = randomUUID();
    const legacyId = BigInt(2000 + ++paid);
    await w.db.insert(variants).values({ ...b, id, legacyId, title: `Ebook ${paid}`, position: 50 + paid, requiresShipping: false, inventoryTracked: false });
    const res = await attach(id, extra);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return { variant: { id, gid: `gid://shopify/ProductVariant/${legacyId}`, title: `Ebook ${paid}` }, asset: res.json.digitalAsset ?? res.json };
  }
  const buy = async (variant: { id: string; gid: string; title: string }) => w.place([{ variant, quantity: 1 }]);
  const grantsOf = (orderId: string) => w.db.select().from(digitalDownloadGrants).where(and(eq(digitalDownloadGrants.orgId, w.shop.orgId), eq(digitalDownloadGrants.orderId, orderId)));
  const linkOf = async (orderId: string) => {
    const [grant] = await grantsOf(orderId);
    return new URL(downloadUrl(PUBLIC_URL, SECRET, grant));
  };
  const fetchLink = async (url: URL) => await app.request(url.pathname + url.search);

  test("attaching stores a private file with a safe name and lists it; a paid order is granted a link that downloads the file with safe headers", async () => {
    const { variant, asset } = await digitalVariant({ maxDownloads: 2, linkTtlDays: 7 });
    assert.equal(asset.filename, "My Book.pdf");
    assert.equal(asset.byteSize, FILE.byteLength);
    assert.deepEqual([asset.maxDownloads, asset.linkTtlDays], [2, 7]);
    const listed = await admin("GET", `/variants/${variant.id}/digital-assets`);
    assert.deepEqual(listed.json.digitalAssets.map((a: any) => a.id), [asset.id]);
    const [row] = await w.db.select().from(digitalAssets).where(eq(digitalAssets.id, asset.id));
    assert.match(row.storageKey, new RegExp(`^${w.shop.orgId}/digital/[0-9a-f-]{36}$`));
    assert.equal(await storage.read?.(w.shop.orgId, "digital"), null, "no public path names a private file");

    const order = await buy(variant);
    const grants = await grantsOf(order.id);
    assert.equal(grants.length, 1);
    assert.equal(grants[0].maxDownloads, 2);
    assert.ok(grants[0].expiresAt && Math.abs(grants[0].expiresAt.getTime() - Date.now() - 7 * 86_400_000) < 120_000);

    const res = await fetchLink(await linkOf(order.id));
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), FILE);
    assert.equal(res.headers.get("content-disposition")?.startsWith('attachment; filename="My Book.pdf"'), true);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("content-type"), "application/pdf");
  });

  test("a grant is made once per order line and asset, and a download past maxDownloads is a 410", async () => {
    const { variant } = await digitalVariant({ maxDownloads: 2 });
    const order = await buy(variant);
    const url = await linkOf(order.id);
    assert.equal((await fetchLink(url)).status, 200);
    assert.equal((await fetchLink(url)).status, 200);
    const third = await fetchLink(url);
    assert.equal(third.status, 410);
    assert.match(await third.text(), /limit/);
    assert.equal((await grantsOf(order.id))[0].downloadCount, 2);
    // Issuing again (a hold released, a retry) makes nothing new.
    const [row] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    const { issueDigitalGrants } = await import("./store.ts");
    assert.equal(await withTx(w.db, (tx) => issueDigitalGrants(tx, row), { orgId: w.shop.orgId }), 0);
  });

  test("concurrent downloads never pass the cap", async () => {
    const { variant } = await digitalVariant({ maxDownloads: 3 });
    const order = await buy(variant);
    const url = await linkOf(order.id);
    const statuses = (await Promise.all(Array.from({ length: 9 }, () => fetchLink(url).then((r) => r.status)))).sort();
    assert.deepEqual(statuses, [200, 200, 200, 410, 410, 410, 410, 410, 410]);
    assert.equal((await grantsOf(order.id))[0].downloadCount, 3);
  });

  test("an order with no digital variant gets no grant; an unlimited asset has no cap and no expiry when linkTtlDays is null", async () => {
    const plain = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.deepEqual(await grantsOf(plain.id), []);
    const { variant } = await digitalVariant({ linkTtlDays: null });
    const order = await buy(variant);
    const [grant] = await grantsOf(order.id);
    assert.deepEqual([grant.maxDownloads, grant.expiresAt], [null, null]);
    for (let i = 0; i < 4; i++) assert.equal((await fetchLink(await linkOf(order.id))).status, 200);
  });

  test("cancelling the order revokes the grant at once", async () => {
    const { variant } = await digitalVariant();
    const order = await buy(variant);
    const url = await linkOf(order.id);
    assert.equal((await fetchLink(url)).status, 200);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.ok((await grantsOf(order.id))[0].revokedAt, "revoked in the same transaction as the cancel");
    assert.equal((await fetchLink(url)).status, 410);
    const shown = await admin("GET", `/orders/${order.id}/digital-grants`);
    assert.equal(shown.json.digitalGrants[0].status, "revoked");
  });

  test("a full refund stops downloads even though nothing revoked the row", async () => {
    const { variant } = await digitalVariant();
    const order = await buy(variant);
    const url = await linkOf(order.id);
    assert.equal((await fetchLink(url)).status, 200);
    const refunded = await app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify({ amountMinor: Number(order.totalMinor), reason: "digital" }),
    });
    assert.equal(refunded.status, 201, await refunded.text());
    const [after] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after.financialStatus, "refunded");
    assert.equal((await fetchLink(url)).status, 410);
  });

  test("a tampered signature, a grant of another shop, a malformed id and an expired link are all refused", async () => {
    const { variant } = await digitalVariant();
    const order = await buy(variant);
    const url = await linkOf(order.id);
    const sig = url.searchParams.get("sig")!;
    for (const bad of [`${sig.slice(0, -2)}xx`, sig.toUpperCase(), "", "a".repeat(500)]) {
      const res = await app.request(`${url.pathname}?sig=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 404, `sig ${bad.slice(0, 12)}`);
      assert.equal(res.headers.get("content-disposition"), null);
    }
    assert.equal((await app.request(url.pathname)).status, 404, "no sig");
    const other = await seedShop(w.db);
    assert.equal((await app.request(`/downloads/${other.orgId}/${url.pathname.split("/").pop()}?sig=${sig}`)).status, 404, "another shop's path with this shop's grant");
    assert.equal((await app.request(`/downloads/${w.shop.orgId}/not-a-uuid?sig=${sig}`)).status, 404);
    assert.equal((await grantsOf(order.id))[0].downloadCount, 0, "none of that counted");
    await w.db.update(digitalDownloadGrants).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(digitalDownloadGrants.orderId, order.id));
    const expired = await fetchLink(url);
    assert.equal(expired.status, 410);
    assert.match(await expired.text(), /expired.*Contact the shop and quote your order number/s);
  });

  test("staff revoke and reissue: reissue kills the old link, restarts the count and the lifetime, and the new link works", async () => {
    const { variant } = await digitalVariant({ maxDownloads: 1 });
    const order = await buy(variant);
    const oldUrl = await linkOf(order.id);
    assert.equal((await fetchLink(oldUrl)).status, 200);
    assert.equal((await fetchLink(oldUrl)).status, 410);
    const revoked = await admin("POST", `/orders/${order.id}/digital-grants/revoke`, {});
    assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
    const reissued = await admin("POST", `/orders/${order.id}/digital-grants/reissue`, {});
    assert.equal(reissued.status, 200, JSON.stringify(reissued.json));
    const shown = (await admin("GET", `/orders/${order.id}/digital-grants`)).json.digitalGrants[0];
    assert.equal(shown.status, "active");
    assert.equal(shown.downloadCount, 0);
    assert.equal((await fetchLink(oldUrl)).status, 404, "the old link no longer verifies");
    const fresh = new URL(shown.downloadUrl);
    assert.notEqual(fresh.search, oldUrl.search);
    assert.equal((await fetchLink(fresh)).status, 200);
    // An order that owes nothing cannot be reissued.
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.equal((await admin("POST", `/orders/${order.id}/digital-grants/reissue`, {})).status, 409);
  });

  test("a file attached after the sale is granted by reissue", async () => {
    const { variant } = await digitalVariant();
    const order = await buy(variant);
    assert.equal((await attach(variant.id, { filename: "bonus.zip", contentType: "application/zip" })).status, 201);
    assert.equal((await grantsOf(order.id)).length, 1);
    assert.equal((await admin("POST", `/orders/${order.id}/digital-grants/reissue`, {})).status, 200);
    assert.equal((await grantsOf(order.id)).length, 2);
  });

  test("the thank-you page and the order status page show the links, and not after the order is cancelled", async () => {
    const { variant } = await digitalVariant({ maxDownloads: 5 });
    const order = await buy(variant);
    const url = await linkOf(order.id);
    const thanks = await app.request(`/orders/thanks?session_id=${order.stripeCheckoutSessionId}`);
    assert.equal(thanks.status, 200);
    const thanksHtml = await thanks.text();
    assert.ok(thanksHtml.includes(`href="${url.href.replace(/&/g, "&amp;")}"`), "the thank-you page links the download");
    assert.match(thanksHtml, /5 downloads left/);
    const status = new URL(orderStatusLink(PUBLIC_URL, SECRET, order, new Date(w.c.clock.now)));
    const statusHtml = await (await app.request(status.pathname + status.search)).text();
    assert.ok(statusHtml.includes(url.pathname), "the status page links the download");
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    const [cancelled] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    const after = await (await app.request(status.pathname + status.search)).text();
    assert.equal(after.includes(url.pathname), false);
    assert.equal(cancelled.status, "cancelled");
  });

  test("deleting the asset removes its private file and its grants; attach refuses a missing variant and a bad cap", async () => {
    const { variant, asset } = await digitalVariant();
    const [row] = await w.db.select().from(digitalAssets).where(eq(digitalAssets.id, asset.id));
    const order = await buy(variant);
    assert.ok(await storage.readPrivate?.(row.storageKey));
    const del = await admin("DELETE", `/variants/${variant.id}/digital-assets/${asset.id}`);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(await storage.readPrivate?.(row.storageKey), null);
    assert.deepEqual(await grantsOf(order.id), []);
    assert.equal((await admin("DELETE", `/variants/${variant.id}/digital-assets/${asset.id}`)).status, 404);
    assert.equal((await attach(randomUUID())).status, 404);
    assert.equal((await attach(variant.id, { maxDownloads: 0 })).status, 400);
    assert.equal((await attach(variant.id, { linkTtlDays: 99999 })).status, 400);
    assert.equal((await attach(variant.id, { dataBase64: "" })).status, 400);
  });

  test("the grant's signature is bound to its org, id and digest", () => {
    const a = grantSignature(SECRET, "o1", "g1", "d1");
    assert.notEqual(a, grantSignature(SECRET, "o2", "g1", "d1"));
    assert.notEqual(a, grantSignature(SECRET, "o1", "g2", "d1"));
    assert.notEqual(a, grantSignature(SECRET, "o1", "g1", "d2"));
    assert.notEqual(a, grantSignature(`${SECRET}x`, "o1", "g1", "d1"));
  });
});

describe("digital downloads under forced row-level security, two shops in one database", () => {
  test("each shop sees, claims and writes only its own assets and grants", async () => {
    const w = await orderWorld("digitalrls");
    const role = `cm_digrls_${randomBytes(6).toString("hex")}`;
    const password = randomBytes(24).toString("hex");
    await w.t.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    const appDb = restrictedConnection(w.t.url, role, password, 3);
    try {
      const other = await seedShop(w.db);
      const asset = (orgId: string, variantId: string) => ({
        orgId, id: randomUUID(), variantId, filename: "a.pdf", contentType: "application/pdf", byteSize: 1, storageKey: `${orgId}/digital/${randomUUID()}`, sha256: "0".repeat(64),
      });
      const mine = asset(w.shop.orgId, w.shop.B.id);
      const theirs = asset(other.orgId, other.B.id);
      await w.db.insert(digitalAssets).values([mine, theirs]);
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const [grant] = await w.db.select().from(digitalDownloadGrants).where(eq(digitalDownloadGrants.orderId, order.id));
      assert.ok(grant, "the paid order was granted a link");

      // Background deliveries from the order above must be done before the activation script takes its table locks.
      await settleBackgroundDeliveries();
      await settleBackgroundEmails();
      await settleWebhookDeliveries();
      await grantAppRole(w.t.pool, role);
      await w.t.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
      const forced = await w.t.pool.query("select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('cm__digital_assets', 'cm__digital_download_grants') order by relname");
      assert.deepEqual(forced.rows.map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity]), [["cm__digital_assets", true, true], ["cm__digital_download_grants", true, true]]);

      const assetsSeen = (orgId: string) => withTx(appDb.db, (tx) => tx.select({ id: digitalAssets.id, orgId: digitalAssets.orgId }).from(digitalAssets), { orgId });
      assert.deepEqual((await assetsSeen(w.shop.orgId)).map((r) => r.id), [mine.id]);
      assert.deepEqual((await assetsSeen(other.orgId)).map((r) => r.id), [theirs.id]);
      assert.deepEqual(await appDb.db.select().from(digitalAssets), [], "no shop bound, nothing seen");

      const grantsSeen = (orgId: string) => withTx(appDb.db, (tx) => tx.select({ id: digitalDownloadGrants.id }).from(digitalDownloadGrants), { orgId });
      assert.deepEqual((await grantsSeen(w.shop.orgId)).map((r) => r.id), [grant.id]);
      assert.deepEqual(await grantsSeen(other.orgId), []);

      // A write naming another shop is refused by the policy.
      await assert.rejects(withTx(appDb.db, (tx) => tx.insert(digitalAssets).values(asset(other.orgId, other.B.id)), { orgId: w.shop.orgId }), denied);
      // The app role cannot delete a grant (grants are revoked, never deleted).
      await assert.rejects(withTx(appDb.db, (tx) => tx.delete(digitalDownloadGrants), { orgId: w.shop.orgId }), (error: unknown) => /permission denied/.test(String((error as Error).cause ?? error)));

      // Claims: the owner shop's session counts a download with the right signature; the other shop's session cannot see the grant at all.
      const sig = grantSignature(SECRET, grant.orgId, grant.id, grant.tokenSha256);
      assert.deepEqual(await withTx(appDb.db, (tx) => claimDownload(tx, other.orgId, grant.id, SECRET, sig), { orgId: other.orgId }), { kind: "not_found" });
      assert.deepEqual(await withTx(appDb.db, (tx) => claimDownload(tx, w.shop.orgId, grant.id, SECRET, "wrong"), { orgId: w.shop.orgId }), { kind: "not_found" });
      const ok = await withTx(appDb.db, (tx) => claimDownload(tx, w.shop.orgId, grant.id, SECRET, sig), { orgId: w.shop.orgId });
      assert.equal(ok.kind, "ok");
      assert.deepEqual((await withTx(appDb.db, (tx) => listGrants(tx, w.shop.orgId, order.id), { orgId: w.shop.orgId })).map((g) => g.downloadCount), [1]);
      assert.deepEqual(await withTx(appDb.db, (tx) => listGrants(tx, w.shop.orgId, order.id), { orgId: other.orgId }), []);
    } finally {
      await appDb.pool.end();
      await w.t.pool.query(`reassign owned by ${role} to current_user; drop owned by ${role}; drop role ${role}`).catch(() => undefined);
      await w.done();
    }
  });
});
