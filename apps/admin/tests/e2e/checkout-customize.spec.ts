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
  await page.getByLabel("Color scheme").click();
  await page.getByRole("option", { name: "Dark" }).click();
  await page.getByLabel("Header layout").click();
  await page.getByRole("option", { name: "Inline" }).click();
  await expect(preview).toHaveCSS("color-scheme", "dark");
  await expect(preview.getByRole("button", { name: "Apply" })).toBeDisabled();
  await page.getByLabel("Preview discount code").fill("EXAMPLE");
  await expect(preview.getByRole("button", { name: "Apply" })).toBeEnabled();

  await button("Blocks").click();
  await expect(button("Save")).toBeDisabled();
  const type = page.getByLabel(/Block type/);
  await type.click();
  await page.getByRole("option", { name: "Callout banner" }).click();
  await button("Add block").click();
  await page.getByLabel("Title", { exact: true }).fill("Pickup available");
  await page.getByLabel("Message", { exact: true }).fill("Select a store during checkout.");
  await page.keyboard.press("Escape");
  await type.click();
  await page.getByRole("option", { name: "Quote card" }).click();
  await button("Add block").click();
  await page.getByLabel("Quote", { exact: true }).fill("Very helpful.");
  await page.getByLabel("Attribution").fill("Sample shopper");
  await page.keyboard.press("Escape");
  await expect(preview).toContainText("Very helpful.");

  const rows = page.getByRole("list", { name: "Block order" }).getByRole("listitem");
  await rows.last().getByRole("button", { name: /Move Quote card .* up/ }).press("Enter");
  await expect(rows.last()).toContainText("Callout banner");
  await rows.nth(current.blocks.length).locator("[draggable=true]").dragTo(rows.last());
  await expect(rows.last()).toContainText("Quote card");
  await rows.last().getByRole("button", { name: /^Quote card/ }).click();
  await page.getByLabel("Placement").click();
  await page.getByRole("option", { name: "Thank you · below details" }).click();
  await expect(page.getByLabel("Placement")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Quote card" })).toBeHidden();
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
  const conflict = page.getByRole("dialog", { name: "Block order" });
  await expect(conflict.getByText("Checkout blocks changed")).toBeVisible();
  await conflict.getByRole("button", { name: "Cancel" }).click();
  await rows.last().getByRole("button", { name: /^Quote card/ }).click();
  await expect(page.getByLabel("Quote", { exact: true })).toHaveValue("Very helpful.");
  await page.keyboard.press("Escape");
  await button("Reload").click();
  await expect(page.getByRole("list", { name: "Block order" }).getByRole("listitem")).toHaveCount(current.blocks.length);
});
