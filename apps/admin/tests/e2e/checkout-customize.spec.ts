import { expect, test } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

test("Customize previews edits, reorders blocks and keeps the draft on a version conflict", async ({ page }) => {
  await signIn(page, loadFixture().keys.owner);
  await page.goto("/settings/checkout");
  await page.getByRole("link", { name: "Customize", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/checkout\/theme$/);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const preview = page.getByRole("region", { name: "Checkout preview" });
  const current = await (await page.request.get("/api/admin/checkout-blocks")).json();
  await button("Dark").click();
  await button("Inline").click();
  await expect(preview).toHaveCSS("color-scheme", "dark");
  await expect(preview.getByRole("button", { name: "Apply" })).toBeDisabled();
  await page.getByLabel("Preview discount code").fill("EXAMPLE");
  await expect(preview.getByRole("button", { name: "Apply" })).toBeEnabled();

  await button("Blocks").click();
  const type = page.getByLabel(/Block type/);
  await type.selectOption("callout_banner");
  await button("Add block").click();
  await page.getByLabel("Title", { exact: true }).fill("Pickup available");
  await page.getByLabel("Message", { exact: true }).fill("Select a store during checkout.");
  await type.selectOption("quote_card");
  await button("Add block").click();
  await page.getByLabel("Quote", { exact: true }).fill("Very helpful.");
  await page.getByLabel("Attribution").fill("Sample shopper");
  await expect(preview).toContainText("Very helpful.");

  const rows = page.getByRole("list", { name: "Block order" }).getByRole("listitem");
  await rows.last().getByRole("button", { name: /Move Quote card .* up/ }).press("Enter");
  await expect(rows.last()).toContainText("Callout banner");
  await rows.nth(current.blocks.length).locator("[draggable=true]").dragTo(rows.last());
  await expect(rows.last()).toContainText("Quote card");
  await page.getByLabel("Placement").selectOption("thank_you_after_details");
  await expect(page.getByRole("region", { name: "Thank you preview" })).toContainText("Very helpful.");

  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }

  await page.route("**/api/admin/checkout-blocks", (route) =>
    route.fulfill({ status: 409, json: { error: "Version conflict" } }));
  const pending = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/admin/checkout-blocks"));
  await button("Save").click();
  const body = (await pending).postDataJSON();
  expect(body.expectedVersion).toBe(current.version);
  expect(body.blocks.at(-1)).toMatchObject({ type: "quote_card", slot: "thank_you_after_details", order: current.blocks.length + 1 });
  await expect(page.getByText("This page changed since you opened it")).toBeVisible();
  await expect(page.getByLabel("Quote", { exact: true })).toHaveValue("Very helpful.");
  await button("Reload").click();
  await expect(page.getByRole("list", { name: "Block order" }).getByRole("listitem")).toHaveCount(current.blocks.length);
});
