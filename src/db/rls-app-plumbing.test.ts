// Proves that every non-money Step 1 call site wired with `{ orgId }` reads/writes its own org under a NOSUPERUSER NOBYPASSRLS role
// and sees zero rows of another org. Setup and verification run on the admin handle; app code runs on the restricted handle.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { cartGid, readCart, writeCart } from "../cart/cart.ts";
import { sweepExpiredCheckouts } from "../checkout/sweep.ts";
import { seedShop } from "../checkout/test-support.ts";
import { issuePreview } from "../content/sections/preview.ts";
import { seedSections } from "../content/sections/seed.ts";
import { createAddress, deleteAddress, updateAddress } from "../customer/addresses.ts";
import { registerClient } from "../customer/clients.ts";
import { recordEmailConsent } from "../customer/consent.ts";
import { updateProfile } from "../customer/profile.ts";
import { checkLoginCode, issueLoginCode, issueTokens, refreshTokens } from "../customer/store.ts";
import { fulfillmentOrderExecutors } from "../fulfillment/executors.ts";
import { buildExecutors } from "../governance/executors.ts";
import { expireDue, insertRequest, settleRequest } from "../governance/ledger.ts";
import { reportOutcome } from "../governance/outcome-outbox.ts";
import type { Actor } from "../governance/port.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { registerModuleRoutes } from "../modules/runtime.ts";
import { withTx } from "./client.ts";
import { restrictedTestDatabase } from "./rls-test-support.ts";
import {
  carts, checkouts, collections, contentPreviews, customerAddresses, customerConsents, customers,
  customerTokens, govOutcomeOutbox, govRequests, inventoryLevels, inventoryReservations, localDeliverySettings,
  metaobjectDefinitions, packingSlipTemplates, pages, products,
} from "./schema.ts";

const actorFor = (orgId: string, id = "owner-1", role: "owner" | "staff" = "owner"): Actor => ({
  orgId, kind: "person", id, display: "Owner", role,
});

test("governance executors, ledger, standalone decide, and outcome outbox bind app.org_id under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_gov");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const now = new Date("2026-12-12T00:00:00Z");

  // 1. insertRequest + buildExecutors().write ("cm.product.create") + settleRequest
  const reqA = await insertRequest(app.db, "standalone", {
    orgId: a.orgId, action: "cm.product.create", params: {}, paramsSha256: "sha-a",
    movesMoney: false, level: 1, requester: actorFor(a.orgId), idempotencyKey: "k-create-a",
    status: "approved", executor: "commerce", approval: "policy", reason: "ok", now,
  });
  const executors = buildExecutors({});
  const created = await executors["cm.product.create"]!(
    { db: app.db, orgId: a.orgId, requestId: reqA.id, requester: actorFor(a.orgId) },
    { body: { handle: "rls-mug", title: "RLS Mug" } },
  );
  assert.equal(created.status, 201);
  const settled = await settleRequest(app.db, "standalone", a.orgId, reqA.id, { ok: true, detail: { status: 201 } });
  assert.equal(settled.status, "executed");

  // Cross-org isolation: org A cannot update org B's seeded product or settle org B's request.
  const [prodB] = await admin.db.select().from(products).where(eq(products.orgId, b.orgId));
  await assert.rejects(
    executors["cm.product.update"]!(
      { db: app.db, orgId: a.orgId, requestId: reqA.id, requester: actorFor(a.orgId) },
      { id: prodB.id, expectedVersion: prodB.version, body: { title: "Hijacked" } },
    ),
    /not found/i,
  );
  const [prodBAfter] = await admin.db.select().from(products).where(eq(products.id, prodB.id));
  assert.equal(prodBAfter.title, prodB.title);

  // 2. expireDue expires only org A's pending request and leaves org B's untouched.
  const pendingA = await insertRequest(admin.db, "standalone", {
    orgId: a.orgId, action: "cm.product.create", params: {}, paramsSha256: "sha-pa",
    movesMoney: false, level: 3, requester: actorFor(a.orgId), idempotencyKey: "k-pend-a",
    status: "pending", executor: "commerce", approval: null, reason: "wait", now,
  });
  const pendingB = await insertRequest(admin.db, "standalone", {
    orgId: b.orgId, action: "cm.product.create", params: {}, paramsSha256: "sha-pb",
    movesMoney: false, level: 3, requester: actorFor(b.orgId), idempotencyKey: "k-pend-b",
    status: "pending", executor: "commerce", approval: null, reason: "wait", now,
  });
  await assert.rejects(
    settleRequest(app.db, "standalone", a.orgId, pendingB.id, { ok: true, detail: { status: 200 } }),
    /no such request/i,
  );
  const later = new Date(now.getTime() + 10 * 24 * 3600_000);
  await expireDue(app.db, a.orgId, "standalone", later);
  const [afterA] = await admin.db.select({ status: govRequests.status }).from(govRequests).where(eq(govRequests.id, pendingA.id));
  const [afterB] = await admin.db.select({ status: govRequests.status }).from(govRequests).where(eq(govRequests.id, pendingB.id));
  assert.equal(afterA.status, "expired");
  assert.equal(afterB.status, "pending");

  // 3. standalone.decide approves org A's pending request and cannot see org B's.
  const decideA = await insertRequest(admin.db, "standalone", {
    orgId: a.orgId, action: "cm.product.create", params: {}, paramsSha256: "sha-da",
    movesMoney: false, level: 3, requester: actorFor(a.orgId, "staff-1", "staff"), idempotencyKey: "k-dec-a",
    status: "pending", executor: "commerce", approval: null, reason: "wait", now,
  });
  const standalone = standaloneGovernance(app.db, { now: () => now });
  const approved = await standalone.decide(a.orgId, decideA.id, actorFor(a.orgId, "owner-2", "owner"), "approve", "looks good");
  assert.equal(approved.status, "approved");
  await assert.rejects(
    standalone.decide(a.orgId, pendingB.id, actorFor(a.orgId, "owner-2", "owner"), "approve"),
    /no such request/i,
  );

  // 4. outcome-outbox reportOutcome + sendClaim under restricted role.
  const baseReqA = await insertRequest(admin.db, "base", {
    orgId: a.orgId, action: "cm.product.create", params: {}, paramsSha256: "sha-ba",
    movesMoney: false, level: 2, requester: actorFor(a.orgId), idempotencyKey: "k-base-a",
    status: "approved", executor: "commerce", approval: "policy", reason: "ok", baseRequestId: "base-req-1", now,
  });
  const sent: string[] = [];
  const reported = await reportOutcome(
    app.db, { orgId: a.orgId, requestId: baseReqA.id }, { ok: true, detail: { status: 201 } },
    async (baseId) => { sent.push(baseId); return null; }, () => now, 5_000,
  );
  assert.equal(reported.status, "executed");
  assert.deepEqual(sent, ["base-req-1"]);
  const [outboxRow] = await admin.db.select({ state: govOutcomeOutbox.state }).from(govOutcomeOutbox)
    .where(and(eq(govOutcomeOutbox.orgId, a.orgId), eq(govOutcomeOutbox.requestId, baseReqA.id)));
  assert.equal(outboxRow.state, "delivered");
});

test("cart writeCart and readCart isolate tenants under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_cart");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);

  const ctxA = { ...a.ctx, db: app.db };
  const madeA = await writeCart(ctxA, { kind: "create", input: { lines: [{ merchandiseId: a.A.gid, quantity: 1 }] } });
  assert.equal(madeA.userErrors.length, 0);
  assert.ok(madeA.cart);

  const madeB = await writeCart(b.ctx, { kind: "create", input: { lines: [{ merchandiseId: b.A.gid, quantity: 1 }] } });
  assert.ok(madeB.cart);

  const gidA = cartGid(madeA.cart.credentials);
  const gidB = cartGid(madeB.cart.credentials);
  const snapA = await readCart(ctxA, gidA);
  assert.ok(snapA);
  assert.equal(snapA.cart.orgId, a.orgId);

  // Org A cannot read or mutate org B's cart.
  assert.equal(await readCart(ctxA, gidB), null);
  const hijack = await writeCart(ctxA, { kind: "note", note: "hijacked" }, gidB);
  assert.equal(hijack.cart, null);
  assert.ok(hijack.userErrors.length > 0);
  const [cartB] = await admin.db.select({ note: carts.note }).from(carts).where(eq(carts.id, madeB.cart.cart.id));
  assert.equal(cartB.note, null);
});

test("module read route binds app.org_id under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_mod");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);

  const custA = randomUUIDv7();
  const custB = randomUUIDv7();
  await admin.db.insert(customers).values([
    { orgId: a.orgId, id: custA, legacyId: 501n, email: "a@example.com" },
    { orgId: b.orgId, id: custB, legacyId: 502n, email: "b@example.com" },
  ]);
  await admin.pool.query(
    "insert into base.cm__mod_loyalty_balances (org_id, customer_id, points) values ($1, $2, 42), ($3, $4, 99)",
    [a.orgId, custA, b.orgId, custB],
  );

  const hono = new Hono();
  const stubKit = {
    org: "/admin/v1/orgs/:orgId",
    db: app.db,
    write: () => async (c: Context) => c.json({}, 200),
    read: (fn: (db: typeof app.db, orgId: string, c: Context) => Promise<unknown>) => async (c: Context) => {
      try { return c.json(await fn(app.db, c.req.param("orgId")!, c)); }
      catch (err) {
        if (err instanceof UserError) return c.json({ error: err.message }, err.status);
        throw err;
      }
    },
  } as unknown as AdminKit;
  registerModuleRoutes(hono, stubKit);

  const ownRes = await hono.request(`/admin/v1/orgs/${a.orgId}/modules/loyalty/balance?customerId=gid://shopify/Customer/501`);
  assert.equal(ownRes.status, 200);
  assert.equal((await ownRes.json()).points, 42);

  // Org A cannot read org B's customer or loyalty balance.
  const crossRes = await hono.request(`/admin/v1/orgs/${a.orgId}/modules/loyalty/balance?customerId=gid://shopify/Customer/502`);
  assert.equal(crossRes.status, 404);
});

test("customer profile, addresses, consent, clients, login codes, and refreshTokens isolate tenants under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_cust");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const now = new Date("2026-12-12T00:00:00Z");
  const secret = "test-customer-secret-for-rls-proof";

  const custAId = randomUUIDv7();
  const custBId = randomUUIDv7();
  await admin.db.insert(customers).values([
    { orgId: a.orgId, id: custAId, legacyId: 601n, email: "alice@example.com", firstName: "OldA" },
    { orgId: b.orgId, id: custBId, legacyId: 602n, email: "bob@example.com", firstName: "OldB" },
  ]);

  // registerClient
  const clientA = await registerClient(app.db, a.orgId, { redirectUris: ["https://shop-a.example/cb"], public: true });
  const clientB = await registerClient(admin.db, b.orgId, { redirectUris: ["https://shop-b.example/cb"], public: true });
  assert.ok(clientA.clientId);

  // issueLoginCode + checkLoginCode
  const codeA = await issueLoginCode(app.db, secret, a.orgId, "alice@example.com", now);
  const codeB = await issueLoginCode(admin.db, secret, b.orgId, "bob@example.com", now);
  assert.equal(await checkLoginCode(app.db, secret, a.orgId, "bob@example.com", codeB, now), "expired");
  assert.equal(await checkLoginCode(app.db, secret, a.orgId, "alice@example.com", codeA, now), "ok");

  // updateProfile
  assert.deepEqual((await updateProfile(app.db, a.orgId, custAId, { firstName: "Alice" }, now)).errors, []);
  const crossProfile = await updateProfile(app.db, a.orgId, custBId, { firstName: "Hijack" }, now);
  assert.ok(crossProfile.errors.length > 0);
  const [afterCustB] = await admin.db.select({ firstName: customers.firstName }).from(customers).where(eq(customers.id, custBId));
  assert.equal(afterCustB.firstName, "OldB");

  // createAddress, updateAddress, deleteAddress
  const addr1 = await createAddress(app.db, a.orgId, custAId, { address1: "1 Main St", city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A1" }, true, now);
  assert.deepEqual(addr1.errors, []);
  const addr2 = await createAddress(app.db, a.orgId, custAId, { address1: "2 King St", city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A2" }, false, now);
  assert.deepEqual(addr2.errors, []);
  const updated = await updateAddress(app.db, a.orgId, custAId, addr2.address!.legacyId, { address1: "22 King St" }, null, now);
  assert.deepEqual(updated.errors, []);
  const deleted = await deleteAddress(app.db, a.orgId, custAId, addr2.address!.legacyId, now);
  assert.deepEqual(deleted.errors, []);
  const crossAddr = await createAddress(app.db, a.orgId, custBId, { address1: "9 Evil St", city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A9" }, true, now);
  assert.ok(crossAddr.errors.length > 0);
  assert.equal((await admin.db.select().from(customerAddresses).where(eq(customerAddresses.orgId, b.orgId))).length, 0);

  // recordEmailConsent
  const consentA = await recordEmailConsent(app.db, a.orgId, custAId, "subscribed", "account", now);
  assert.ok(consentA?.acceptsMarketing);
  assert.equal(await recordEmailConsent(app.db, a.orgId, custBId, "subscribed", "account", now), null);
  assert.equal((await admin.db.select().from(customerConsents).where(eq(customerConsents.orgId, b.orgId))).length, 0);

  // refreshTokens (rotation + replay revocation)
  const tokA = await withTx(admin.db, (tx) => issueTokens(tx, a.orgId, custAId, clientA.clientId, now, "openid email"), { orgId: a.orgId });
  const tokB = await withTx(admin.db, (tx) => issueTokens(tx, b.orgId, custBId, clientB.clientId, now, "openid email"), { orgId: b.orgId });
  assert.equal(await refreshTokens(app.db, tokB.refreshToken, clientB.clientId, now, a.orgId), null);
  const rotated = await refreshTokens(app.db, tokA.refreshToken, clientA.clientId, now, a.orgId);
  assert.ok(rotated);
  assert.equal(rotated.orgId, a.orgId);
  // Replay of spent token revokes org A's whole session via the second withTx, leaving org B untouched.
  assert.equal(await refreshTokens(app.db, tokA.refreshToken, clientA.clientId, now, a.orgId), null);
  const tokensA = await admin.db.select({ revokedAt: customerTokens.revokedAt }).from(customerTokens).where(eq(customerTokens.orgId, a.orgId));
  assert.ok(tokensA.every((r) => r.revokedAt !== null));
  const tokensB = await admin.db.select({ revokedAt: customerTokens.revokedAt }).from(customerTokens).where(eq(customerTokens.orgId, b.orgId));
  assert.ok(tokensB.every((r) => r.revokedAt === null));
});

test("fulfillment executors bind app.org_id and block cross-org writes under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_ful");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const execs = fulfillmentOrderExecutors({ background: () => {} });
  const ctxA = { db: app.db, orgId: a.orgId, requestId: randomUUID(), requester: actorFor(a.orgId) };

  const slip = await execs["cm.packing_slip_template.set"]!(ctxA, { body: { body: "<p>Pack A</p>" } });
  assert.equal(slip.status, 200);
  const [tplA] = await admin.db.select().from(packingSlipTemplates).where(eq(packingSlipTemplates.orgId, a.orgId));
  assert.ok(tplA);

  const ld = await execs["cm.local_delivery.settings_set"]!(ctxA, { id: a.locationId, body: { enabled: true } });
  assert.equal(ld.status, 200);
  const [ldA] = await admin.db.select().from(localDeliverySettings).where(eq(localDeliverySettings.orgId, a.orgId));
  assert.equal(ldA.enabled, true);

  await assert.rejects(
    execs["cm.local_delivery.settings_set"]!(ctxA, { id: b.locationId, body: { enabled: true } }),
    /not found/i,
  );
  assert.equal((await admin.db.select().from(localDeliverySettings).where(eq(localDeliverySettings.orgId, b.orgId))).length, 0);
});

test("content seedSections and issuePreview isolate tenants under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_content");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  await admin.db.insert(collections).values({ orgId: a.orgId, id: randomUUIDv7(), legacyId: 701n, handle: "featured", title: "Featured" });

  const seeded = await seedSections(app.db, a.orgId);
  assert.equal(seeded.seeded, true);
  assert.ok((await admin.db.select().from(metaobjectDefinitions).where(eq(metaobjectDefinitions.orgId, a.orgId))).length > 0);
  assert.equal((await admin.db.select().from(metaobjectDefinitions).where(eq(metaobjectDefinitions.orgId, b.orgId))).length, 0);

  const pageAId = randomUUIDv7();
  const pageBId = randomUUIDv7();
  await admin.db.insert(pages).values([
    { orgId: a.orgId, id: pageAId, legacyId: 801n, handle: "about-a", title: "About A", bodyHtml: "<p>A</p>" },
    { orgId: b.orgId, id: pageBId, legacyId: 802n, handle: "about-b", title: "About B", bodyHtml: "<p>B</p>" },
  ]);
  const previewA = await issuePreview(
    { db: app.db, orgId: a.orgId, requestId: randomUUID(), requester: actorFor(a.orgId) },
    { kind: "page", id: pageAId },
  );
  assert.equal(previewA.status, 201);
  assert.equal((await admin.db.select().from(contentPreviews).where(eq(contentPreviews.orgId, a.orgId))).length, 1);

  await assert.rejects(
    issuePreview({ db: app.db, orgId: a.orgId, requestId: randomUUID(), requester: actorFor(a.orgId) }, { kind: "page", id: pageBId }),
    /Content not found/,
  );
  assert.equal((await admin.db.select().from(contentPreviews).where(eq(contentPreviews.orgId, b.orgId))).length, 0);
});

test("sweepExpiredCheckouts boundedTx sweeps only its own shop under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_sweep_app");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const expiredAt = new Date("2026-01-01T00:00:00Z");
  const now = new Date("2026-12-12T00:00:00Z");

  const seedExpiredCheckout = async (shop: typeof a) => {
    const made = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] } });
    const checkoutId = randomUUIDv7();
    await admin.db.insert(checkouts).values({
      orgId: shop.orgId, id: checkoutId, cartId: made.cart!.cart.id, cartVersion: made.cart!.cart.version, status: "open",
      currency: "CAD", subtotalMinor: 2000n, discountMinor: 0n, shippingMinor: 500n, taxMinor: 0n, totalMinor: 2500n,
      lines: [], expiresAt: expiredAt,
    });
    await admin.db.update(inventoryLevels).set({ reserved: 1 })
      .where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, shop.A.id), eq(inventoryLevels.locationId, shop.locationId)));
    await admin.db.insert(inventoryReservations).values({
      orgId: shop.orgId, id: randomUUIDv7(), checkoutId, variantId: shop.A.id, locationId: shop.locationId, quantity: 1, expiresAt: expiredAt,
    });
    return checkoutId;
  };
  const ckA = await seedExpiredCheckout(a);
  const ckB = await seedExpiredCheckout(b);

  const result = await sweepExpiredCheckouts(app.db, { paymentsShop: a.orgId, now });
  assert.equal(result.released, 1);

  const [afterA] = await admin.db.select({ status: checkouts.status }).from(checkouts).where(eq(checkouts.id, ckA));
  const [afterB] = await admin.db.select({ status: checkouts.status }).from(checkouts).where(eq(checkouts.id, ckB));
  assert.equal(afterA.status, "expired");
  assert.equal(afterB.status, "open");
});
