import { inDeliveryPanel, productAction } from "./product-delivery.ts";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { SHOTS_DIR, engine, loadFixture, shoot, signIn } from "./inv-helpers.ts";

// Engine bodies are read loosely in these specs; the assertions name the fields they care about.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const run = Date.now().toString(36);

/** A product made for this run (the seeded ones are shared with other specs): two variants, Medium and Large. */
async function newProduct(title: string) {
  const made = await engine<Json>("POST", "/products", { title, handle: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"), vendor: "U2 Vendor", productType: "Probe" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = made.body.id as string;
  for (const [size, sku] of [["Medium", "M"], ["Large", "L"]] as const) {
    const v = await engine<Json>("POST", `/products/${id}/variants`, { priceMinor: 1500, sku: `U2-${run}-${sku}`, options: [{ name: "Size", value: size }] });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
  }
  return id;
}

const read = async (id: string) => (await engine<Json>("GET", `/products/${id}`)).body;
const variantOf = (p: Json, title: string) => (p.variants as Json[]).find((v) => v.title === title)!;
const metafields = async (type: string, id: string) => ((await engine<Json>("GET", `/metafields?ownerType=${type}&ownerId=${id}`)).body.metafields as Json[]).map((m) => `${m.namespace}.${m.key}=${m.value}`);

/** One card at 1440 and 390 px, into the shots folder next to the full-page ones. */
async function shootCard(page: Page, card: Locator, name: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await card.scrollIntoViewIfNeeded();
    await card.screenshot({ path: path.join(SHOTS_DIR, `${name}-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** Removes the shop-wide definition this spec makes, so other screens do not list an empty row for it. */
async function dropDefinitions(match: (name: string) => boolean) {
  const defs = (await engine<{ definitions: Json[] }>("GET", "/metafield-definitions")).body.definitions;
  for (const d of defs.filter((x) => match(String(x.name)))) await engine("DELETE", `/metafield-definitions/${d.id}`, { expectedVersion: d.version });
}

const done = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
const saveBar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });

test.describe("INV product editor cards", () => {
  test.afterAll(async () => {
    await dropDefinitions((name) => name === "U2 Material");
  });

  test.beforeEach(async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
  });

  test("saving a price after disabling tracking leaves inventory untouched", async ({ page }) => {
    const id = await newProduct(`Tracking ${run}`);
    await page.goto(`/products/${id}`);
    await productAction(page, "Edit options");
    const track = page.getByRole("switch", { name: "Track quantity for Medium" });
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(save).toHaveCount(1);
    await track.click();
    await page.locator('a[href="/orders"]:visible').first().click();
    await expect(page.getByRole("dialog")).toContainText("Leave without saving?");
    await page.keyboard.press("Escape");
    await save.click();
    await expect(saveBar(page)).toBeHidden();
    const untracked = variantOf(await read(id), "Medium");
    expect(untracked.inventoryTracked).toBe(false);
    await page.getByLabel("Price for Medium", { exact: true }).fill("16");
    const request = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith(`/variants/${untracked.id}`));
    await save.click();
    expect((await request).postDataJSON()).toEqual({ expectedVersion: untracked.version, priceMinor: 1600 });
    await expect(saveBar(page)).toBeHidden();
    const medium = variantOf(await read(id), "Medium");
    expect(medium.inventoryTracked).toBe(false);
    expect(Number(medium.priceMinor)).toBe(1600);
    await expect(track).toHaveAttribute("aria-checked", "false");
  });

  test("edits metafields, barcode, selling and tracking, tax, shipping and the gift card flag, per variant", async ({ page }) => {
    const id = await newProduct(`U2 Cards ${run}`);
    // A definition is shared by every product in the shop, so this run makes one with a fixed key and deletes it at the end.
    const key = "u2_material";
    await dropDefinitions((name) => name === "U2 Material");
    const def = await engine<Json>("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", key, name: "U2 Material", type: "single_line_text_field" });
    expect(def.status, JSON.stringify(def.body)).toBe(201);

    await page.goto(`/products/${id}`);
    await inDeliveryPanel(page, () => expect(page.getByRole("dialog", { name: "Delivery and taxes" }).getByRole("region", { name: "Tax and shipping" })).toBeVisible());
    await productAction(page, "Custom fields");
    // The definition's name is shown, not custom.mat…
    const material = page.getByLabel("U2 Material value");
    await expect(material).toBeVisible();
    await done(page);
    await productAction(page, "Edit options");
    await expect(page.getByRole("textbox", { name: "Barcode for Medium" })).toHaveValue("");
    await expect(page.getByRole("switch", { name: "Track quantity for Medium" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("checkbox", { name: "Sell when out of stock for Medium" })).toHaveAttribute("aria-checked", "false");
    await inDeliveryPanel(page, () => expect(page.getByRole("checkbox", { name: "This product is a gift card" })).toHaveAttribute("aria-checked", "false"));
    await expect(saveBar(page)).toBeHidden();

    await productAction(page, "Custom fields");
    await material.fill("Organic cotton");
    await page.getByRole("button", { name: "Add metafield" }).first().click();
    await page.getByLabel("Metafield key").fill("care");
    await page.getByLabel("custom.care value").fill("Cold wash");
    await done(page);
    await page.getByRole("textbox", { name: "Barcode for Medium" }).fill("0123456789012");
    await page.getByRole("checkbox", { name: "Sell when out of stock for Medium" }).click();
    await inDeliveryPanel(page, () => page.getByRole("checkbox", { name: "Charge tax on this product (Medium)" }).click());
    await page.getByRole("button", { name: "Large", exact: true }).click();
    await page.getByRole("switch", { name: "Track quantity for Large" }).click();
    await inDeliveryPanel(page, () => page.getByRole("checkbox", { name: "This is a physical product (Large)" }).click());
    await inDeliveryPanel(page, () => page.getByRole("checkbox", { name: "This product is a gift card" }).click());
    await expect(saveBar(page)).toBeVisible();
    await shoot(page, "product-cards");
    await shootCard(page, page.getByRole("region", { name: "Inventory settings" }), "product-card-inventory");
    await inDeliveryPanel(page, () => shootCard(page, page.getByRole("region", { name: "Tax and shipping" }), "product-card-tax-shipping"));
    await productAction(page, "Custom fields");
    await shootCard(page, page.getByRole("region", { name: "Product metafields" }), "product-card-metafields");
    await done(page);

    await saveBar(page).getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Changes saved" })).toBeVisible();
    await expect(saveBar(page)).toBeHidden();

    // What the engine holds.
    const p = await read(id);
    expect(p.isGiftCard).toBe(true);
    expect(variantOf(p, "Medium")).toMatchObject({ barcode: "0123456789012", inventoryPolicy: "continue", taxable: false, inventoryTracked: true, requiresShipping: true });
    expect(variantOf(p, "Large")).toMatchObject({ barcode: null, inventoryPolicy: "deny", taxable: true, inventoryTracked: false, requiresShipping: false });
    expect(await metafields("PRODUCT", id)).toEqual(expect.arrayContaining([`custom.${key}=Organic cotton`, "custom.care=Cold wash"]));

    // And what the page shows after a reload.
    await page.reload();
    await productAction(page, "Custom fields");
    await expect(page.getByLabel("U2 Material value")).toHaveValue("Organic cotton");
    await done(page);
    await productAction(page, "Edit options");
    await expect(page.getByRole("textbox", { name: "Barcode for Medium" })).toHaveValue("0123456789012");
    await expect(page.getByRole("checkbox", { name: "Sell when out of stock for Medium" })).toHaveAttribute("aria-checked", "true");
    await inDeliveryPanel(page, () => expect(page.getByRole("checkbox", { name: "Charge tax on this product (Medium)" })).toHaveAttribute("aria-checked", "false"));
    await page.getByRole("button", { name: "Large", exact: true }).click();
    await expect(page.getByRole("switch", { name: "Track quantity for Large" })).toHaveAttribute("aria-checked", "false");
    await inDeliveryPanel(page, () => expect(page.getByRole("checkbox", { name: "This product is a gift card" })).toHaveAttribute("aria-checked", "true"));

    await productAction(page, "Custom fields");
    // A variant metafield, then remove a product metafield.
    // The variant picker is the kit's Select (a Radix combobox), not a native select: open it and choose the option.
    await page.getByRole("combobox", { name: "Variant", exact: true }).click();
    await page.getByRole("option", { name: "Large", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Variant", exact: true })).toHaveText("Large");
    const variantCard = page.getByRole("region", { name: "Variant metafields" });
    await variantCard.getByRole("button", { name: "Add metafield" }).click();
    await variantCard.getByLabel("Metafield key").fill("batch");
    await variantCard.getByLabel("custom.batch value").fill("B-7");
    await page.getByRole("button", { name: "Remove custom.care" }).click();
    await done(page);
    await saveBar(page).getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Changes saved" })).toBeVisible();
    const large = variantOf(await read(id), "Large");
    expect(await metafields("PRODUCTVARIANT", large.id)).toEqual(["custom.batch=B-7"]);
    expect(await metafields("PRODUCT", id)).not.toContain("custom.care=Cold wash");
    await productAction(page, "Custom fields");
    await shootCard(page, page.getByRole("region", { name: "Variant metafields" }), "product-card-variant-metafields");
  });

  test("duplicates a product and lands on the copy", async ({ page }) => {
    const id = await newProduct(`U2 Original ${run}`);
    await engine("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: id, namespace: "custom", key: "origin", type: "single_line_text_field", value: "Peru" }] });
    await page.goto(`/products/${id}`);
    const dialog = page.getByRole("dialog", { name: `Duplicate U2 Original ${run}` });
    // A click before the page has hydrated is lost; click again until the dialog opens (never once it is open).
    await expect(async () => {
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Duplicate" }).click();
      await expect(dialog).toBeVisible({ timeout: 2000 });
    }).toPass();
    await expect(dialog.getByLabel("Title")).toHaveValue(`U2 Original ${run}, copy`);
    await dialog.getByLabel("Title").fill(`U2 Copy ${run}`);
    const duplicateSkus = dialog.getByRole("checkbox", { name: "Duplicate SKUs" });
    await expect(duplicateSkus).not.toBeChecked();
    await duplicateSkus.check();
    await expect(duplicateSkus).toBeChecked();
    await shootCard(page, dialog, "product-duplicate-dialog");
    await dialog.getByRole("button", { name: "Duplicate product" }).click();

    await expect(page).toHaveURL(new RegExp(`/products/(?!${id})[0-9a-f-]{36}\\?`));
    // The product page title is the product title, with no "Edit:" prefix (26280e83).
    await expect(page.getByRole("heading", { level: 1, name: `U2 Copy ${run}` })).toBeVisible();
    await inDeliveryPanel(page, () => expect(page.getByRole("dialog", { name: "Delivery and taxes" }).getByRole("region", { name: "Tax and shipping" })).toBeVisible());
    await productAction(page, "Custom fields");
    await expect(page.getByLabel("custom.origin value")).toHaveValue("Peru");
    const copyId = new URL(page.url()).pathname.split("/").pop()!;
    const copy = await read(copyId);
    expect(copy).toMatchObject({ title: `U2 Copy ${run}`, status: "draft" });
    expect((copy.variants as Json[]).map((v) => v.sku).sort()).toEqual([`U2-${run}-L`, `U2-${run}-M`]);
    // The original is untouched.
    expect((await read(id)).title).toBe(`U2 Original ${run}`);
  });

  test("says when the product changed since it was opened", async ({ page }) => {
    const id = await newProduct(`U2 Conflict ${run}`);
    await page.goto(`/products/${id}`);
    await productAction(page, "Edit options");
    await page.getByRole("textbox", { name: "Barcode for Medium" }).fill("777");
    const medium = variantOf(await read(id), "Medium");
    expect((await engine("PATCH", `/variants/${medium.id}`, { expectedVersion: medium.version, barcode: "888" })).status).toBe(200);
    await saveBar(page).getByRole("button", { name: "Save" }).click();
    const banner = page.locator("[role=alert]", { hasText: "This product changed" });
    await expect(banner).toBeVisible();
    await expect(banner).not.toContainText(/version/i);
    page.once("dialog", dialog => dialog.accept());
    await Promise.all([page.waitForEvent("load"), banner.getByRole("button", { name: "Reload" }).click()]);
    await productAction(page, "Edit options");
    await expect(page.getByRole("textbox", { name: "Barcode for Medium" })).toHaveValue("888");
    await expect(banner).toBeHidden();
    await expect(saveBar(page)).toBeHidden();
  });
});
