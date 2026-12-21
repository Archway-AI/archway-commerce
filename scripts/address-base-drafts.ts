// Makes src/orders/address-base-drafts.json: what the draft-order route of a checkout of m1/v1 (the code before ADMINFIX1) stored for each shape in
// src/orders/address-shapes.ts. The migration test starts from these rows, so it proves 0519 against what that route really wrote, not against a guess.
//   DATABASE_URL=postgres://.../commerce_t_x node scripts/address-base-drafts.ts <path of an m1/v1 checkout with node_modules> > src/orders/address-base-drafts.json
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LOSSY, NORMAL } from "../src/orders/address-shapes.ts";

const base = process.argv[2];
if (!base) { console.error("usage: node scripts/address-base-drafts.ts <m1/v1 checkout>"); process.exit(2); }
const { orderWorld } = await import(pathToFileURL(resolve(base, "src/orders/test-support.ts")).href) as typeof import("../src/orders/test-support.ts");

const w = await orderWorld("basedrafts");
try {
  const rows = [];
  for (const shape of [...LOSSY, ...NORMAL]) {
    const made = await w.admin("POST", "/draft-orders", { email: "base@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: shape.input, billingAddress: shape.input });
    assert.equal(made.status, 201, `${shape.id}: ${JSON.stringify(made.json)}`);
    const stored = (await w.t.pool.query("select shipping_address as s, billing_address as b from base.cm__draft_orders where id = $1", [made.json.draftOrder.id])).rows[0];
    rows.push({ id: shape.id, input: shape.input, shipping: stored.s, billing: stored.b });
  }
  console.log(JSON.stringify(rows, null, 2));
} finally { await w.done(); }
