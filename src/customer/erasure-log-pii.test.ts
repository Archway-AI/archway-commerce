// A shopper's address sent in the wrong shape is refused with a message to them; none of it reaches the error log.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import { customers } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { customerApp, newClient, query, signIn } from "./test-support.ts";

test("a malformed address variable writes nothing about the address to the log", async () => {
  const lines: string[] = [];
  const restoreLog = setLogSink((line) => { lines.push(typeof line === "string" ? line : JSON.stringify(line)); });
  const t = await testDatabase("erasurelogpii");
  try {
    const shop = await seedShop(t.db);
    const c = customerApp(t.db, new FakeStripe());
    const client = await newClient(t.db, shop.orgId);
    const email = "log@zqr-log.test";
    await t.db.insert(customers).values({ orgId: shop.orgId, id: "01900000-0000-7000-8000-000000000001", legacyId: 501n, email });
    const { tokens } = await signIn(c, client, email);
    const CREATE = "mutation($address: CustomerAddressInput!) { customerAddressCreate(address: $address) { userErrors { message } } }";
    const bad = [
      "Zqrfirst Zqrlast +14165550199 9 Zqrstreet",
      { firstName: "Zqrfirst", address1: "9 Zqrstreet", phoneNumber: "+14165550199", zip: 90210 },
      { firstName: ["Zqrfirst"], address1: { line: "9 Zqrstreet" }, phoneNumber: "+14165550199" },
      { fullName: "Zqrfirst Zqrlast", address1: "9 Zqrstreet" },
    ];
    for (const address of bad) {
      const { json } = await query(c, tokens.access_token, CREATE, { address });
      assert.ok(json.errors?.length, JSON.stringify(json));
      assert.equal(json.errors![0].extensions.code, "BAD_USER_INPUT", JSON.stringify(json.errors));
    }
    const logged = lines.join("\n");
    for (const word of ["Zqrfirst", "Zqrlast", "Zqrstreet", "4165550199", "90210"]) assert.ok(!logged.includes(word), `${word} in ${logged.slice(0, 1500)}`);
  } finally {
    restoreLog();
    await t.drop();
  }
});
