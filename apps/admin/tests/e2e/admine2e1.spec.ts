// ADMINE2E1: the two product defects VAL3 found. The draft order's address country is the kit's Select, never a native <select>, and it still sends the
// chosen country; each column in "Choose columns" is a checkbox named by its column.
import { expect, test } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

test("draft order: the address country is the kit's Select, and the country picked is the one sent", async ({ page }) => {
  await signIn(page, loadFixture().keys.owner);
  await page.goto("/drafts/new", { waitUntil: "networkidle" });
  expect(await page.locator("select:not([aria-hidden='true'])").count()).toBe(0);
  const country = page.getByRole("combobox", { name: "Shipping country" });
  await expect(country).toHaveText("Canada");
  await expect(async () => {
    await country.click();
    await expect(page.getByRole("option", { name: "United States" })).toBeVisible({ timeout: 2000 });
  }).toPass();
  await page.getByRole("option", { name: "United States" }).click();
  await expect(country).toHaveText("United States");
  await page.getByLabel("Shipping address", { exact: true }).fill("1 Main St");
  await page.getByLabel("Shipping city").fill("Buffalo");
  // The request is read and then stopped, so no draft is saved: aux2.spec expects an empty Drafts list later in the same run.
  let body: { shippingAddress?: { countryCode?: string; city?: string } } | null = null;
  await page.route("**/api/admin/draft-orders", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    body = route.request().postDataJSON() as typeof body;
    return route.abort("failed");
  });
  await page.getByRole("button", { name: "Create draft order" }).click();
  await expect.poll(() => body?.shippingAddress).toMatchObject({ countryCode: "US", city: "Buffalo" });
});

test("index table: each column in Choose columns is a checkbox named by its column, and unchecking it hides the column", async ({ page }) => {
  await signIn(page, loadFixture().keys.owner);
  await page.goto("/discounts", { waitUntil: "networkidle" });
  const table = page.getByTestId("index-discounts");
  await expect(table.getByRole("columnheader", { name: "How it applies" })).toBeVisible();
  await table.getByRole("button", { name: "Add filter" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Selection, columns and sorting" }).click();
  await table.getByRole("button", { name: "Choose columns" }).click();
  const menu = page.getByRole("menu");
  const items = menu.getByRole("menuitemcheckbox");
  await expect(items.first()).toBeVisible();
  for (const item of await items.all()) {
    const label = (await item.textContent())?.trim() ?? "";
    expect(label).not.toBe("");
    await expect(item).toHaveAccessibleName(label);
    // Named by a label of its own, so assistive tech and getByLabel find it by the column's name.
    await expect(menu.getByLabel(label, { exact: true })).toHaveAttribute("role", "menuitemcheckbox");
  }
  await menu.getByLabel("How it applies", { exact: true }).click();
  await expect(menu.getByLabel("How it applies", { exact: true })).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await expect(table.getByRole("columnheader", { name: "How it applies" })).toHaveCount(0);
});
