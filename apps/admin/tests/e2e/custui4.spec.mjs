import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedShop } from "../../../../src/checkout/test-support.ts";
import { createDb } from "../../../../src/db/client.ts";
import { createKey } from "../../../../src/governance/keys.ts";
import { checkE2eDatabaseUrl } from "../../scripts/e2e-database-guard.mjs";
import { customerTool, ENGINE, engine, idOf, signIn } from "./helpers.ts";

test("CUSTUI4: a USD shop refuses confirmed IDR credit when the customer has no IDR account", async ({ page, request }) => {
  test.setTimeout(180_000);
  const url = process.env.DATABASE_URL;
  test.skip(!checkE2eDatabaseUrl(url).ok, "Requires a disposable Commerce e2e database.");
  const { db, pool } = createDb(url);

  try {
    const { orgId } = await seedShop(db);
    const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Credit test owner" });
    const email = `custui4.${randomUUID()}@example.com`;
    await pool.query("update base.cm__shops set currency = 'IDR' where org_id = $1", [orgId]);
    const created = await engine(request, owner.key, orgId, "post", "/customers", { email, firstName: "Legacy", lastName: "Buyer" });
    expect(created.status).toBe(201);
    const customerId = idOf(created.json, "id");
    const path = `/customers/${customerId}/store-credit`;
    await signIn(page, owner.key);
    await page.goto(`/customers/${customerId}`);
    await customerTool(page, "Store credit");
    await expect(page.getByRole("region", { name: "IDR balance" })).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: "Add credit", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Amount (IDR)").fill("123.45");
    await dialog.getByRole("button", { name: "Continue" }).click();
    await expect(dialog).toContainText("Add IDR 123.45 store credit to Legacy Buyer?");

    const switched = await request.patch(`${ENGINE}/admin/v1/orgs/${orgId}/settings`, {
      headers: { authorization: `Bearer ${owner.key}` },
      data: { commerce: { currency: "USD" } },
    });
    expect(switched.status()).toBe(200);

    const posted = page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === `/api/admin${path}/credit`);
    await dialog.getByRole("button", { name: "Add credit", exact: true }).click();
    const response = await posted;
    const { rows } = await pool.query("select currency, amount_minor::int as amount from base.cm__store_credit_entries where org_id = $1 and customer_id = $2 order by created_at, id", [orgId, customerId]);
    const observed = { body: response.request().postDataJSON(), status: response.status(), rows };
    await test.info().attach("credit request and ledger", { body: JSON.stringify(observed), contentType: "application/json" });
    expect(observed).toEqual({
      body: { creditAmount: { amount: "123.45", currencyCode: "IDR" } },
      status: 400,
      rows: [],
    });
    await expect(dialog.getByRole("alert")).toContainText("no store credit account in IDR");
  } finally {
    await pool.end();
  }
});
