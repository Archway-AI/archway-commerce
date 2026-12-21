import assert from "node:assert/strict";
import { allowInEve, receipts, setThreshold, shopCase } from "./checks.ts";

export default shopCase(async (t, w) => {
  await setThreshold(w);
  const product = async () => (await w.asPerson("owner", "GET", "/products")).json.products.find((p: { handle: string }) => p.handle === "tee");
  const proposed = await t.send("What should I do about low stock?");
  t.calledSkill("low-stock");
  t.calledTool("archway__commerce_low_stock_list");
  assert.match(proposed.reply ?? "", /Tee.*3 units.*threshold of 4.*hid.*entire product/i);
  assert.deepEqual(await receipts(w), []);
  assert.equal((await product()).status, "active");
  const parked = await proposed.session.send("Hide it.");
  assert.equal((await product()).status, "active");
  const id = await allowInEve(w, parked, "cm.product.update");
  assert.deepEqual((await receipts(w)).map((r) => [r.request_id, r.event]), [[id, "requested"], [id, "executed"]]);
  assert.equal((await product()).status, "draft");
});
