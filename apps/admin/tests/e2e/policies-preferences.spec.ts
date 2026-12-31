import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ENGINE, SHOTS_DIR, loadFixture, signIn } from "./helpers.ts";

test.use({ viewport: { width: 1440, height: 900 } });

async function storefrontShop(request: APIRequestContext, fields: string) {
  const response = await request.post(`${ENGINE}/api/2026-10/graphql.json`, {
    headers: { "X-Shopify-Storefront-Access-Token": loadFixture().storefrontToken },
    data: { query: `{ shop { ${fields} } }` },
  });
  expect(response.status()).toBe(200);
  const result = await response.json();
  expect(result.errors).toBeUndefined();
  return result.data.shop;
}

async function screenshot(page: Page, name: string) {
  await mkdir(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-1440.png`) });
}

test.beforeEach(async ({ page }) => {
  await signIn(page, loadFixture().keys.owner);
});

test("a merchant can format a policy and publish its HTML to the Storefront", async ({ page, request }) => {
  await page.goto("/settings/policies");
  const title = "Purchase options cancellation policy";
  const row = page.getByRole("link", { name: new RegExp(title, "i") });
  const dialog = page.getByRole("dialog", { name: "Written policies" });
  const editor = dialog.getByRole("textbox", { name: `${title} text`, exact: true });
  const message = "Managing your subscription";
  await row.click();
  await dialog.getByRole("button", { name: "Formatting", exact: true }).click();
  await editor.fill(message);
  await editor.press("ControlOrMeta+a");
  await dialog.getByRole("button", { name: "Bold", exact: true }).click();
  const html = `<p><strong>${message}</strong></p>`;
  await dialog.getByRole("button", { name: "Show HTML" }).click();
  await expect(dialog.getByRole("textbox", { name: `${title} text HTML` })).toHaveValue(html);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const shop = await storefrontShop(request, "subscriptionPolicy { id body }");
  expect(shop.subscriptionPolicy.body).toBe(html);
  expect(shop.subscriptionPolicy.id).toBeNull();
  await page.reload();
  await expect(editor.locator("strong")).toHaveText(message);
  await screenshot(page, "policy-editor");

  await editor.press("ControlOrMeta+a");
  await editor.press("Backspace");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect((await storefrontShop(request, "subscriptionPolicy { id }")).subscriptionPolicy).toBeNull();
  await expect(dialog.getByTestId("policy-publish-status")).toHaveText("No policy set");
  await dialog.getByRole("link", { name: "Cancel" }).click();
  await expect(row).toContainText("Not published");
  await screenshot(page, "policies");
});

test("Online Store preferences persist and the home description is public", async ({ page, request }) => {
  await page.goto("/settings/sales-channels");
  await page.getByRole("listitem").filter({ hasText: "Online Store" }).getByRole("link", { name: "Preferences" }).click();
  const preferences = page.getByRole("dialog");
  const title = preferences.getByLabel("Home page title", { exact: true });
  const description = page.getByLabel("Description", { exact: true });
  const image = page.getByRole("img", { name: "Social sharing image preview" });
  const homeTitle = "Archway Goods | Everyday essentials";
  const homeDescription = "Explore everyday essentials from Archway Goods.";
  await title.fill(homeTitle);
  await description.fill(homeDescription);
  await page.getByLabel("Social sharing image file").setInputFiles({
    name: "share.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  });
  await expect(image).toBeVisible();
  const preview = await image.evaluate((img: HTMLImageElement) => img.src);
  await preferences.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(title).toHaveValue(homeTitle);
  await expect(description).toHaveValue(homeDescription);
  await expect(image).toHaveJSProperty("src", preview);
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(await storefrontShop(request, "name description")).toEqual({ name: "Archway Goods", description: homeDescription });
  await screenshot(page, "online-store-preferences");
});
