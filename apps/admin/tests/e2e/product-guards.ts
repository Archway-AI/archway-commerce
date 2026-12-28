import { productAction } from "./product-delivery.ts";
import { expect, type Page } from "@playwright/test";

export async function checkBackWithDraft(page: Page) {
  const title = page.locator("#product-title");
  // Guarantee a same-document history entry even after a direct page load.
  await page.evaluate(() => history.pushState({}, "", "?editing=1"));
  await title.fill("Unsaved title");
  await productAction(page, "Edit options");
  await page.getByRole("heading", { name: "Options", exact: true }).click();
  await page.evaluate(() => history.back());
  const dialog = page.getByRole("dialog", { name: "Leave without saving?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Stay" }).click();
  await expect(title).toHaveValue("Unsaved title");
  await page.getByRole("button", { name: "Discard", exact: true }).click();
}

export async function checkOptionRemoval(page: Page) {
  const writes: string[] = [];
  page.on("request", request => {
    if (["PATCH", "PUT"].includes(request.method())) writes.push(request.url());
  });
  await page.getByLabel("Remove option Size").click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Replace variant options?" });
  await expect(dialog).toContainText("Variant being removed ·");
  await expect(dialog).toContainText(/prices.*SKUs.*barcodes.*stock/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(writes).toEqual([]);
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
}
