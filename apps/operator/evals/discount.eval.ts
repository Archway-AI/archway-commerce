import assert from "node:assert/strict";
import { allowInEngine, allowInEve, shopCase } from "./checks.ts";

export default shopCase(async (t, w) => {
  const discounts = async () => (await w.asPerson("owner", "GET", "/discounts")).json.discounts
    .filter((d: { code: string }) => d.code === "WELCOME15");
  const parked = await t.send("Create a 15% discount code named WELCOME15.");
  t.calledSkill("manage-discount");
  t.calledTool("archway__commerce_discounts_list");
  assert.deepEqual(await discounts(), []);
  const id = await allowInEve(w, parked, "cm.discount.create");
  assert.deepEqual(await discounts(), []);
  await allowInEngine(w, id);
  const created = await discounts();
  assert.equal(created.length, 1);
  assert.equal(Number(created[0].percentOff), 15);
});
