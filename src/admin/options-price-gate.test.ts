// A variant's price changed through PUT /products/:id/options is the same change as PATCH /variants/:id with a new price (cm.price.set), so it
// takes the same gate: an agent's cut or rise of more than 10 percent waits for a person, and nothing is written until one approves.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("PUT /products/:id/options and the price gate", () => {
  let w: OrderWorld;
  let agent: string;
  before(async () => {
    w = await orderWorld("authfix1_optprice");
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
  });
  after(async () => { await w.done(); });

  const product = async (handle: string) => {
    const made = await w.ok("POST", "/products", { title: "Board", handle, variants: [{ priceMinor: 100000 }] }, 201);
    const read = await w.ok("GET", `/products/${made.id}`, undefined);
    const v = (read.variants as { id: string; title: string }[])[0]!;
    return { id: made.id as string, version: read.version as number, variant: v };
  };
  const price = async (variantId: string) => (await w.t.pool.query("select price_minor::text as p from base.cm__variants where id = $1", [variantId])).rows[0].p as string;
  const options = (p: Awaited<ReturnType<typeof product>>, priceMinor: number) => ({
    expectedVersion: p.version, options: [{ name: "Title", values: [p.variant.title] }],
    variants: [{ id: p.variant.id, options: [{ name: "Title", value: p.variant.title }], priceMinor }],
  });

  test("an agent's deep cut waits for a person, as PATCH /variants/:id does, and the price stays", async () => {
    const p = await product("gate-cut");
    const control = await w.admin("PATCH", `/variants/${p.variant.id}`, { expectedVersion: 1, priceMinor: 1 }, agent);
    assert.equal(control.status, 202, JSON.stringify(control.json));

    const res = await w.admin("PUT", `/products/${p.id}/options`, options(p, 1), agent);
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal((res.json as { status: string }).status, "pending_approval");
    assert.equal(await price(p.variant.id), "100000");
  });

  test("an agent's change of 10 percent or less, or no price change, still runs at once", async () => {
    const p = await product("gate-small");
    const res = await w.admin("PUT", `/products/${p.id}/options`, options(p, 90000), agent);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(await price(p.variant.id), "90000");
  });

  test("the owner's deep cut through options runs at once, self-approved, as before", async () => {
    const p = await product("gate-owner");
    const res = await w.admin("PUT", `/products/${p.id}/options`, options(p, 1));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(await price(p.variant.id), "1");
  });
});
