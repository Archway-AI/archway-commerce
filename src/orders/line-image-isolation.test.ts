// Tenant isolation of the order page's thumbnail query (src/orders/queries.ts, includeLineImages): two shops that share the product id, the variant ids,
// the order id, the order number and the line ids, where only the other shop's product has an image. The first shop must never see that image,
// whether it reads the order by id or by number; and once it has an image of its own it sees only its own.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "./test-support.ts";
import { getOrder } from "./queries.ts";

type Json = any;

test("an order's line images come only from its own shop, even when two shops share every id", { timeout: 300_000 }, async () => {
  const w = await orderWorld("lineimg", { stockA: 500 });
  const got: Json = {};
  try {
    const org1 = w.shop.orgId;
    const images = async (ref: string, orgId = org1) => {
      const d = (await getOrder(w.db, orgId, ref, { includeLineImages: true })) as Json;
      return Object.fromEntries(d.lines.map((l: Json) => [`${l.productTitle}/${l.variantTitle}`, l.imageUrl]));
    };
    const viaRoute = async (ref: string) => {
      const d = await w.ok("GET", `/orders/${ref}`, undefined);
      return Object.fromEntries((d.lines as Json[]).map((l) => [`${l.productTitle}/${l.variantTitle}`, l.imageUrl]));
    };
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
    got.org1NoMedia = await viaRoute(order.id);
    assert.deepEqual(got.org1NoMedia, { "Tee/Small": null, "Tee/Large": null });
    const org2 = randomUUID();
    await seedShop(w.db, { orgId: org2 });
    const TOKEN2 = (await createKey(w.db, { orgId: org2, kind: "person", role: "owner", display: "Org2" })).key;
    const copy = async (table: string, where: string, extra: Record<string, unknown>) => {
      const res = await w.t.pool.query(`insert into base.${table} select (jsonb_populate_record(null::base.${table}, to_jsonb(x) || $2::jsonb)).* from base.${table} x where ${where} returning id`,
        [org1, JSON.stringify({ org_id: org2, ...extra })]);
      return res.rowCount;
    };
    // Same product id, same variant ids, same order id, same order number, same line ids, in org2.
    const [{ product_id: productId }] = (await w.t.pool.query("select product_id from base.cm__variants where org_id = $1 and id = $2", [org1, w.shop.A.id])).rows;
    got.copied = {
      product: await copy("cm__products", `x.org_id = $1 and x.id = '${productId}'`, { handle: "tee-org2-copy", legacy_id: 9100 }),
      variantA: await copy("cm__variants", `x.org_id = $1 and x.id = '${w.shop.A.id}'`, { legacy_id: 9111 }),
      variantB: await copy("cm__variants", `x.org_id = $1 and x.id = '${w.shop.B.id}'`, { legacy_id: 9112 }),
      order: await copy("cm__orders", `x.org_id = $1 and x.id = '${order.id}'`, { legacy_id: 9200, stripe_checkout_session_id: "cs_org2_copy", stripe_payment_intent_id: "pi_org2_copy", checkout_id: null, customer_id: null }),
      lines: await copy("cm__order_lines", `x.org_id = $1 and x.order_id = '${order.id}'`, {}),
    };
    // org2 gives its copy of the product an image, through its own admin route.
    const r2 = await w.app.request(`/admin/v1/orgs/${org2}/products/${productId}/media`, {
      method: "PUT", headers: { authorization: `Bearer ${TOKEN2}`, "content-type": "application/json" },
      body: JSON.stringify({ media: [{ originalSource: "https://org2.example/LEAK.png" }], replace: true }),
    });
    got.org2MediaStatus = r2.status;
    assert.equal(r2.status, 200, await r2.text());
    got.org2Sees = await images(order.id, org2);
    got.org1AfterOrg2Media = await viaRoute(order.id);
    got.org1ByNumber = await viaRoute(String(order.number));
    assert.deepEqual(got.org1AfterOrg2Media, { "Tee/Small": null, "Tee/Large": null }, "org1 must not see org2's image");
    assert.deepEqual(got.org1ByNumber, { "Tee/Small": null, "Tee/Large": null }, "org1 by number must not see org2's image");
    assert.deepEqual(got.org2Sees, { "Tee/Small": "https://org2.example/LEAK.png", "Tee/Large": "https://org2.example/LEAK.png" });
    // org1 now gets its own image, and must see only its own.
    await w.ok("PUT", `/products/${productId}/media`, { media: [{ originalSource: "https://org1.example/own.png" }], replace: true });
    got.org1Own = await viaRoute(order.id);
    assert.deepEqual(got.org1Own, { "Tee/Small": "https://org1.example/own.png", "Tee/Large": "https://org1.example/own.png" });

  } finally {
    await w.done();
  }
});
