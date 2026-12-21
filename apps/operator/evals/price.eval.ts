import assert from "node:assert/strict";
import { allowInEngine, allowInEve, shopCase } from "./checks.ts";

export default shopCase(async (t, w) => {
  const p = await w.product();
  const price = async () => (await w.asPerson("owner", "GET", `/products/${p.productId}`)).json.variants[0].priceMinor;
  const warning = await t.send(`Change the price of product ${p.productId} to CAD 12.50`);
  t.calledSkill("change-price");
  t.calledTool("archway__commerce_products_get");
  assert.match(warning.reply ?? "", /warning.*25%/i);
  assert.equal(await price(), "1000");
  const parked = await warning.session.send("Apply this price.");
  const id = await allowInEve(w, parked, "cm.price.set");
  assert.equal(await price(), "1000");
  await allowInEngine(w, id);
  assert.equal(await price(), "1250");
});
