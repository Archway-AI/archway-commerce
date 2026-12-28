import { type Page } from "@playwright/test";

export async function productAction(page: Page, name: string) {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

export async function inDeliveryPanel(page: Page, action: () => Promise<void>) {
  await productAction(page, "Delivery and taxes");
  await action();
  await page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
}
