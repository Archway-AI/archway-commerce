import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { graphql } from "graphql";
import pg from "pg";
import { setProductOptionsAndVariants } from "../admin/options.ts";
import { addRedeemCodes } from "../admin/redeem-codes.ts";
import { adminFieldResolver, adminGraphqlSchema } from "../admin-graphql/schema.ts";
import { readCollection } from "../catalog/collection-read.ts";
import { orderConnection } from "../customer/account.ts";
import { principalOf } from "../customer/store.ts";
import { SECRET } from "../customer/test-support.ts";
import { accessForKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createGroup, groupInput, readGroups } from "../subscriptions/plans.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import { withReadOnlyOrgTx, withTx } from "./client.ts";
import { boundTo } from "./org-scope.ts";
import { makeAppRole } from "./rls-test-support.ts";
import { collections, discountCodes } from "./schema.ts";

// pg warns only once per process and may already have queued a query by then.
// Count every overlap independently, including pool queries that use callbacks.
function watchClients(t: TestContext) {
  const active = new WeakMap<pg.Client, number>();
  const counts = { overlaps: 0, warnings: 0 };
  const warning = (error: Error) => {
    if (error.name === "DeprecationWarning" && error.message.includes("Calling client.query()")) counts.warnings++;
  };
  process.on("warning", warning);
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = new Proxy(original, {
    apply(query, client: pg.Client, args) {
      const pending = active.get(client) ?? 0;
      if (pending) counts.overlaps++;
      active.set(client, pending + 1);
      const done = () => active.set(client, active.get(client)! - 1);
      const callback = args.at(-1);
      if (typeof callback === "function") {
        args[args.length - 1] = (...values: unknown[]) => {
          done();
          return callback(...values);
        };
      }
      const result = Reflect.apply(query, client, args);
      if (result instanceof Promise) result.then(done, done);
      return result;
    },
  });
  t.after(() => {
    pg.Client.prototype.query = original;
    process.off("warning", warning);
  });
  return counts;
}

test("transaction writes and scoped reads never overlap queries on one pg client", async (t) => {
  t.after(setLogSink(() => {}));
  const w = await world("pg9_client", { flatShippingMinor: 0n });
  // A superuser skips read batching, so exercise the same restricted login as production.
  const { roleDb: { db } } = await makeAppRole(t, w.t, { grantAll: true, max: 4 });
  const { orgId, B } = w.shop;
  const [discount] = await w.t.db.select().from(discountCodes).limit(1);
  const [collection] = await w.t.db.insert(collections).values({
    orgId, id: randomUUIDv7(), legacyId: 42n, title: "Featured", handle: "featured",
  }).returning();
  const counts = watchClients(t);
  const group = await boundTo(orgId, () => withTx(db, async (tx) => {
    const made = await createGroup(tx, orgId, groupInput(GROUP_BODY(w.product.id), true), { owner: true });
    assert.equal((await readGroups(tx, orgId))[0].plans.length, 2);
    assert.equal((await addRedeemCodes(tx, orgId, discount.id, ["EXTRA"])).importedCount, 1);
    return made;
  }));
  // Omitting A exercises both reference checks. Its seeded stock history blocks removal.
  await assert.rejects(withTx(db, (tx) => setProductOptionsAndVariants(tx, orgId, w.product.id, w.product.version, {
    options: [{ name: "Size", values: ["Large"] }],
    variants: [{ id: B.id, priceMinor: 1000n, options: [{ name: "Size", value: "Large" }] }],
  }), { orgId }), /stock ledger history/);

  const cart = await planCart(w.shop, [{ variant: B, quantity: 1, plan: group.plans[0].gid }]);
  const started = await startCheckout(w, cart);
  assert.equal((await deliver(w.app, orgId, subscriptionSessionEvent(w, started))).status, 200);
  assert.equal((await deliver(w.app, orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
  const { tokens } = await w.signIn("sub@example.com");
  const principal = await principalOf(w.t.db, tokens.access_token, w.c.deps.now());
  const access = await accessForKey(w.t.db, orgId, ADMIN_TOKEN);
  assert.ok(principal && access);

  await withReadOnlyOrgTx(db, orgId, async () => {
    assert.equal((await readCollection(db, orgId, collection.id)).productsCount, 0);
    const page = await orderConnection({ db, principal, secret: SECRET, deps: w.c.deps, memo: new Map() }, { first: 1 });
    assert.equal((await page.nodes[0].lineItems({ first: 1 })).nodes.length, 1);

    const result = await graphql({
      schema: await adminGraphqlSchema(), fieldResolver: adminFieldResolver,
      contextValue: { db, orgId, credential: { ...access, sharedToken: false }, canReadPii: true, memo: new Map() },
      source: `{
        orders(first: 1) { nodes { currentSubtotalPriceSet { shopMoney { amount } } } }
        subscriptionContracts(first: 1) { nodes {
          lines(first: 1) { nodes { variantId productId sellingPlanId } }
          billingAttempts(first: 1) { nodes { id } }
        } }
      }`,
    });
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    assert.match(JSON.stringify(result.data), /currentSubtotalPriceSet/);
    assert.match(JSON.stringify(result.data), /sellingPlanId/);
  });
  await setImmediate(); // Node delivers warnings on the next tick.
  t.diagnostic(JSON.stringify(counts));
  assert.deepEqual(counts, { overlaps: 0, warnings: 0 });
});
