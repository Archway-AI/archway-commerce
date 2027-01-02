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

const saveBar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });

test.describe("INV product editor cards", () => {
  test.afterAll(async () => {
    await dropDefinitions((name) => name === "U2 Material");
  });

  test.beforeEach(async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
  });

  test("edits metafields, barcode, selling and tracking, tax, shipping and the gift card flag, per variant", async ({ page }) => {
    const id = await newProduct(`U2 Cards ${run}`);
    // A definition is shared by every product in the shop, so this run makes one with a fixed key and deletes it at the end.
    const key = "u2_material";
    await dropDefinitions((name) => name === "U2 Material");
    const def = await engine<Json>("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", key, name: "U2 Material", type: "single_line_text_field" });
    expect(def.status, JSON.stringify(def.body)).toBe(201);

    await page.goto(`/products/${id}`);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "Inventory, tax and shipping" })).toBeVisible();
    // The definition's name is shown, not custom.mat…
    const material = main.getByLabel("U2 Material value");
    await expect(material).toBeVisible();
    await expect(main.getByLabel("Barcode (ISBN, UPC, GTIN, etc.) (Medium)")).toHaveValue("");
    await expect(main.getByRole("switch", { name: "Track quantity (Medium)" })).toHaveAttribute("aria-checked", "true");
    await expect(main.getByRole("switch", { name: "Continue selling when out of stock (Medium)" })).toHaveAttribute("aria-checked", "false");
    await expect(main.getByRole("switch", { name: "This product is a gift card" })).toHaveAttribute("aria-checked", "false");
    await expect(saveBar(page)).toBeHidden();

    await material.fill("Organic cotton");
    await main.getByRole("region", { name: "Product metafields" }).getByRole("button", { name: "Add metafield" }).click();
    await main.getByLabel("Metafield key").fill("care");
    await main.getByLabel("custom.care value").fill("Cold wash");
    await main.getByLabel("Barcode (ISBN, UPC, GTIN, etc.) (Medium)").fill("0123456789012");
    await main.getByRole("switch", { name: "Continue selling when out of stock (Medium)" }).click();
    await main.getByRole("switch", { name: "Charge tax on this product (Medium)" }).click();
    await main.getByRole("switch", { name: "Track quantity (Large)" }).click();
    await main.getByRole("switch", { name: "This is a physical product (Large)" }).click();
    await main.getByRole("switch", { name: "This product is a gift card" }).click();
    await expect(saveBar(page)).toBeVisible();
    await shoot(page, "product-cards");
    await shootCard(page, main.getByRole("region", { name: "Inventory settings" }), "product-card-inventory");
    await shootCard(page, main.getByRole("region", { name: "Tax and shipping" }), "product-card-tax-shipping");
    await shootCard(page, main.getByRole("region", { name: "Product metafields" }), "product-card-metafields");

    await saveBar(page).getByRole("button", { name: "Save" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Changes saved" })).toBeVisible();
    await expect(saveBar(page)).toBeHidden();

    // What the engine holds.
    const p = await read(id);
    expect(p.isGiftCard).toBe(true);
    expect(variantOf(p, "Medium")).toMatchObject({ barcode: "0123456789012", inventoryPolicy: "continue", taxable: false, inventoryTracked: true, requiresShipping: true });
    expect(variantOf(p, "Large")).toMatchObject({ barcode: null, inventoryPolicy: "deny", taxable: true, inventoryTracked: false, requiresShipping: false });
    expect(await metafields("PRODUCT", id)).toEqual(expect.arrayContaining([`custom.${key}=Organic cotton`, "custom.care=Cold wash"]));

    // And what the page shows after a reload.
    await page.reload();
    await expect(main.getByLabel("U2 Material value")).toHaveValue("Organic cotton");
    await expect(main.getByLabel("Barcode (ISBN, UPC, GTIN, etc.) (Medium)")).toHaveValue("0123456789012");
    await expect(main.getByRole("switch", { name: "Continue selling when out of stock (Medium)" })).toHaveAttribute("aria-checked", "true");
    await expect(main.getByRole("switch", { name: "Charge tax on this product (Medium)" })).toHaveAttribute("aria-checked", "false");
    await expect(main.getByRole("switch", { name: "Track quantity (Large)" })).toHaveAttribute("aria-checked", "false");
    await expect(main.getByRole("switch", { name: "This product is a gift card" })).toHaveAttribute("aria-checked", "true");

    // A variant metafield, then remove a product metafield.
    // The variant picker is the kit's Select (a Radix combobox), scoped to the Variant metafields card (Digital downloads also has a Variant picker).
    const variantCard = main.getByRole("region", { name: "Variant metafields" });
    const variantPicker = variantCard.getByRole("combobox", { name: "Variant", exact: true });
    await variantPicker.click();
    await page.getByRole("option", { name: "Large", exact: true }).click();
    await expect(variantPicker).toHaveText("Large");
    await variantCard.getByRole("button", { name: "Add metafield" }).click();
    await variantCard.getByLabel("Metafield key").fill("batch");
    await variantCard.getByLabel("custom.batch value").fill("B-7");
    await main.getByRole("button", { name: "Remove custom.care" }).click();
    await saveBar(page).getByRole("button", { name: "Save" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Changes saved" })).toBeVisible();
    const large = variantOf(await read(id), "Large");
    expect(await metafields("PRODUCTVARIANT", large.id)).toEqual(["custom.batch=B-7"]);
    expect(await metafields("PRODUCT", id)).not.toContain("custom.care=Cold wash");
    await shootCard(page, main.getByRole("region", { name: "Variant metafields" }), "product-card-variant-metafields");
  });

  test("duplicates a product and lands on the copy", async ({ page }) => {
    const id = await newProduct(`U2 Original ${run}`);
    await engine("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: id, namespace: "custom", key: "origin", type: "single_line_text_field", value: "Peru" }] });
    await page.goto(`/products/${id}`);
    const dialog = page.getByRole("dialog", { name: "Duplicate product" });
    // A click before the page has hydrated is lost; click again until the dialog opens (never once it is open).
    await expect(async () => {
      await page.getByRole("button", { name: "Duplicate" }).click();
      await expect(dialog).toBeVisible({ timeout: 2000 });
    }).toPass();
    await expect(dialog.getByLabel("Title")).toHaveValue(`Copy of U2 Original ${run}`);
    await dialog.getByLabel("Title").fill(`U2 Copy ${run}`);
    await shootCard(page, dialog, "product-duplicate-dialog");
    await dialog.getByRole("button", { name: "Duplicate" }).click();

    await expect(page).toHaveURL(new RegExp(`/products/(?!${id})[0-9a-f-]{36}$`));
    const main = page.getByRole("main");
    // The product page title is the product title, with no "Edit:" prefix (26280e83).
    await expect(page.getByRole("heading", { level: 1, name: `U2 Copy ${run}` })).toBeVisible();
    await expect(main.getByRole("heading", { name: "Inventory, tax and shipping" })).toBeVisible();
    await expect(main.getByLabel("custom.origin value")).toHaveValue("Peru");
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
    const main = page.getByRole("main");
    await main.getByLabel("Barcode (ISBN, UPC, GTIN, etc.) (Medium)").fill("777");
    const medium = variantOf(await read(id), "Medium");
    expect((await engine("PATCH", `/variants/${medium.id}`, { expectedVersion: medium.version, barcode: "888" })).status).toBe(200);
    await saveBar(page).getByRole("button", { name: "Save" }).click();
    const banner = main.locator("[role=alert]", { hasText: "This item changed since you opened it" });
    await expect(banner).toBeVisible();
    await expect(banner).not.toContainText(/version/i);
    await banner.getByRole("button", { name: "Reload" }).click();
    await expect(main.getByLabel("Barcode (ISBN, UPC, GTIN, etc.) (Medium)")).toHaveValue("888");
    await expect(banner).toBeHidden();
    await expect(saveBar(page)).toBeHidden();
  });
});
