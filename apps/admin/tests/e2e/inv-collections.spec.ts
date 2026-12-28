import { expect, test, type Page } from "@playwright/test";
import { engine, loadFixture, shoot, signIn } from "./inv-helpers.ts";

// Engine bodies are read loosely in these specs; the assertions name the fields they care about.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const run = Date.now().toString(36);

/** The seeded products by handle (the fixture's own product ids are not reliable: tee and tote share one). */
async function seeded() {
  const list = await engine<{ products: Json[] }>("GET", "/products?limit=100");
  const byHandle = (h: string) => list.body.products.find((p) => p.handle === h)!.id as string;
  return { tee: byHandle("heavyweight-cotton-tee"), tote: byHandle("canvas-tote-bag"), mug: byHandle("ceramic-mug") };
}

async function newCollection(title: string, extra: Json = {}) {
  const res = await engine<Json>("POST", "/collections", { title, handle: `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number };
}

async function members(collectionId: string): Promise<string[]> {
  const res = await engine<Json>("GET", `/collections/${collectionId}`);
  return (res.body.products as Json[]).map((p) => p.title as string);
}

const list = (page: Page) => page.getByRole("list", { name: "Products in this collection" });
const save = (page: Page) => page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" });

test.describe("INV collection edit page", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
  });

  test("builds a smart collection with two conditions and shows the products that match", async ({ page }) => {
    const c = await newCollection(`U2 Smart ${run}`);
    await page.goto(`/collections/${c.id}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`U2 Smart ${run}`);
    await expect(page.getByText("There are no products in this collection")).toBeVisible();

    await page.getByRole("radio", { name: /^Smart/ }).check();
    await page.getByRole("combobox", { name: "Condition 1 column" }).click();
    await page.getByRole("option", { name: "Product vendor", exact: true }).click();
    await page.getByRole("textbox", { name: "Condition 1 value" }).fill("Archway Studio");
    await page.getByRole("button", { name: "Add another condition" }).click();
    await page.getByRole("combobox", { name: "Condition 2 column" }).click();
    await page.getByRole("option", { name: "Product type", exact: true }).click();
    await page.getByRole("textbox", { name: "Condition 2 value" }).fill("Bags");
    await shoot(page, "collections-edit-smart");

    await save(page).click();
    await expect(list(page)).toContainText("Canvas Tote Bag");
    await expect(list(page)).not.toContainText("Heavyweight Cotton Tee");
    await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeHidden();
    expect(await members(c.id)).toContain("Canvas Tote Bag");

    // Any condition: the tee (same vendor) joins the tote.
    await page.getByRole("radio", { name: "any condition" }).check();
    await save(page).click();
    await expect(list(page)).toContainText("Heavyweight Cotton Tee");
    await expect(list(page)).toContainText("Canvas Tote Bag");
    await expect(list(page)).not.toContainText("Ceramic Mug");

    // The conditions are still there after a reload.
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Condition 1 value" })).toHaveValue("Archway Studio");
    await expect(page.getByRole("textbox", { name: "Condition 2 value" })).toHaveValue("Bags");
    await expect(page.getByRole("radio", { name: "any condition" })).toBeChecked();

    // An incomplete condition is named, not sent.
    await page.getByRole("textbox", { name: "Condition 2 value" }).fill("");
    await save(page).click();
    await expect(page.getByText("Enter a value.")).toBeVisible();
  });

  test("switches to manual, adds a product, reorders and removes", async ({ page }) => {
    const p = await seeded();
    const c = await newCollection(`U2 Manual ${run}`);
    const rules = await engine<Json>("PUT", `/collections/${c.id}/rules`, {
      expectedVersion: c.version,
      ruleSet: { appliedDisjunctively: false, rules: [{ column: "VENDOR", relation: "EQUALS", condition: "Archway Studio" }] },
    });
    expect(rules.status, JSON.stringify(rules.body)).toBe(200);

    await page.goto(`/collections/${c.id}`);
    await expect(list(page)).toContainText("Canvas Tote Bag");
    await expect(page.getByRole("button", { name: "Add products" })).toBeHidden();

    // Smart to manual: the members stay, the controls to change them appear.
    await page.getByRole("radio", { name: /^Manual/ }).check();
    await save(page).click();
    await expect(page.getByRole("button", { name: "Add products" })).toBeVisible();
    await expect(page.getByLabel("Condition 1 column")).toBeHidden();
    await expect(list(page)).toContainText("Canvas Tote Bag");

    // Add a product with the picker.
    await page.getByRole("button", { name: "Add products" }).click();
    const dialog = page.getByRole("dialog", { name: "Add products" });
    await dialog.getByLabel("Search products").fill("Mug");
    await expect(dialog.getByRole("option", { name: /Ceramic Mug/ })).toBeVisible();
    await dialog.getByLabel("Select Ceramic Mug").check();
    await shoot(page, "collections-add-products");
    await dialog.getByRole("button", { name: "Add 1 product" }).click();
    await expect(dialog).toBeHidden();
    await expect(list(page)).toContainText("Ceramic Mug");
    expect(await members(c.id)).toContain("Ceramic Mug");

    // Reorder: the mug is last; move it to the top. The engine keeps the order.
    const order = async () => (await list(page).getByRole("listitem").allInnerTexts()).map((t) => t.replace(/^\d+\s+/, "").split("\n")[0] ?? "");
    const before = await order();
    expect(before.at(-1)).toMatch(/Ceramic Mug/);
    for (let i = before.length - 1; i > 0; i -= 1) {
      await page.getByRole("button", { name: "Move Ceramic Mug up" }).click();
      await expect.poll(async () => (await order()).findIndex((t) => /Ceramic Mug/.test(t))).toBe(i - 1);
    }
    await expect.poll(async () => (await members(c.id))[0]).toBe("Ceramic Mug");
    await page.reload();
    expect((await order())[0]).toMatch(/Ceramic Mug/);
    await shoot(page, "collections-edit-manual");

    // Remove the tote.
    await page.getByRole("button", { name: "Remove Canvas Tote Bag from collection" }).click();
    await expect(list(page)).not.toContainText("Canvas Tote Bag");
    expect(await members(c.id)).not.toContain("Canvas Tote Bag");
    expect(p.tote).toBeTruthy();
  });

  test("edits the search listing and sort order and they persist", async ({ page }) => {
    const c = await newCollection(`U2 Listing ${run}`);
    await page.goto(`/collections/${c.id}`);
    await page.getByLabel("Page title").fill("Spring picks");
    await page.getByLabel("Meta description").fill("Things we like this spring.");
    await page.getByLabel("Web address").fill(`spring-picks-${run}`);
    await page.getByRole("combobox", { name: "Sort" }).click();
    await page.getByRole("option", { name: "Price: Low to high", exact: true }).click();
    await page.getByLabel("Description", { exact: true }).fill("Fresh for spring");
    await page.getByLabel("Image address").fill("https://cdn.example.test/spring.jpg");
    await page.getByLabel("Alt text").fill("A spring shelf");
    await save(page).click();
    await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeHidden();

    await page.reload();
    await expect(page.getByLabel("Page title")).toHaveValue("Spring picks");
    await expect(page.getByLabel("Meta description")).toHaveValue("Things we like this spring.");
    await expect(page.getByLabel("Web address")).toHaveValue(`spring-picks-${run}`);
    await expect(page.getByRole("combobox", { name: "Sort" })).toHaveText("Sort Price: Low to high");
    await expect(page.getByLabel("Image address")).toHaveValue("https://cdn.example.test/spring.jpg");
    await expect(page.getByLabel("Alt text")).toHaveValue("A spring shelf");
    await expect(page.getByRole("textbox", { name: "Description", exact: true }).locator("p")).toHaveText("Fresh for spring");
    const read = await engine<Json>("GET", `/collections/${c.id}`);
    expect(read.body).toMatchObject({ descriptionHtml: "<p>Fresh for spring</p>", sortOrder: "price", handle: `spring-picks-${run}`, seo: { title: "Spring picks", description: "Things we like this spring." }, image: { url: "https://cdn.example.test/spring.jpg", altText: "A spring shelf" } });
    // Sorted by price, so products cannot be moved by hand.
    await expect(page.getByRole("button", { name: /^Move .* up$/ })).toHaveCount(0);
    await shoot(page, "collections-edit-listing");
  });

  test("says when the collection changed since it was opened", async ({ page }) => {
    const c = await newCollection(`U2 Conflict ${run}`);
    await page.goto(`/collections/${c.id}`);
    await page.getByLabel("Title", { exact: true }).fill(`U2 Conflict ${run} edited`);
    // Someone else saves first.
    const other = await engine<Json>("PATCH", `/collections/${c.id}`, { expectedVersion: c.version, sortOrder: "title" });
    expect(other.status).toBe(200);
    await save(page).click();
    const banner = page.locator("[role=alert]", { hasText: "This item changed since you opened it" });
    await expect(banner).toBeVisible();
    await expect(banner).not.toContainText(/version/i);
    await banner.getByRole("button", { name: "Reload" }).click();
    await expect(page.getByRole("combobox", { name: "Sort" })).toHaveText("Sort Alphabetically: A-Z");
    await expect(banner).toBeHidden();
  });
});
