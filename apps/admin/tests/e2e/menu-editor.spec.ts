import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ENGINE, loadFixture, SHOTS_DIR } from "./helpers";

async function createMenu(page: Page, title: string, handle: string) {
  await page.goto("/content/menus");
  await page.getByRole("button", { name: "Create menu" }).click();
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("Web address", { exact: true }).fill(handle);
  const created = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/api/admin/menus"));
  await page.getByRole("dialog").getByRole("button", { name: "Create menu" }).click();
  expect((await created).ok()).toBeTruthy();
  await page.goto(`/content/menus?q=${handle}`);
  const link = page.getByRole("row").filter({ hasText: handle }).getByRole("link", { name: title, exact: true });
  await expect(link).toBeVisible();
  await link.click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue(title, { timeout: 60_000 });
}

test.use({ viewport: { width: 1440, height: 900 }, trace: "off" });
test.describe.configure({ timeout: 180_000 });

test.beforeEach(async ({ page }) => {
  const fx = loadFixture();
  const session = await page.request.post("/api/auth/sign-in", { data: { key: fx.keys.owner } });
  expect(session.status()).toBe(200);
});

async function addReference(page: Page, label: string, type: "page" | "collection", destination: string) {
  await page.getByRole("button", { name: "Add menu item" }).click();
  const dialog = page.getByRole("form", { name: "Add menu item" });
  await dialog.getByLabel("Label", { exact: true }).fill(label);
  await dialog.getByLabel("Link type").click();
  await page.getByRole("option", { name: type === "page" ? "Page" : "Collection", exact: true }).click();
  await dialog.getByRole("button", { name: `Choose ${type}` }).click();
  await dialog.getByRole("searchbox").fill(destination);
  await dialog.getByRole("button", { name: destination, exact: true }).click();
  await dialog.getByRole("button", { name: "Add item" }).click();
}

async function screenshot(page: Page, name: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `menu-editor-${name}-1440.png`), fullPage: true });
}

async function stayOnPage(page: Page, leave: () => Promise<unknown>) {
  const prompt = page.waitForEvent("dialog", { timeout: 10_000 }).then(async dialog => {
    const message = dialog.message();
    await dialog.dismiss();
    expect(message).toMatch(/not saved/);
  });
  await Promise.all([prompt, leave()]);
}

test("menu links keep their order and depth across Admin and Storefront", async ({ page }) => {
  const handle = `seasonal-navigation-${Date.now()}`;
  await createMenu(page, "Seasonal navigation", handle);
  await addReference(page, "Our story", "page", "About Archway");
  await addReference(page, "Sale", "collection", "Sale items");
  await page.getByRole("button", { name: "Add menu item" }).click();
  const add = page.getByRole("form", { name: "Add menu item" });
  await add.getByLabel("Label", { exact: true }).fill("Journal");
  await add.getByLabel("Link type").click();
  await page.getByRole("option", { name: "Web address", exact: true }).click();
  await add.getByRole("textbox", { name: "Web address", exact: true }).fill("https://journal.example.com/");
  await add.getByRole("button", { name: "Add item" }).click();
  const story = page.getByRole("listitem", { name: "Our story", exact: true });
  await page.getByLabel("Drag Sale", { exact: true }).dragTo(story.locator(":scope > div").first());
  await expect(story.getByRole("listitem", { name: "Sale", exact: true })).toBeVisible();
  await page.getByLabel("Drag Our story", { exact: true }).press("Enter");
  await page.getByRole("button", { name: "Indent Our story" }).press("Enter");
  await page.getByLabel("Drag Journal", { exact: true }).press("Enter");
  await page.getByRole("button", { name: "Move Journal up" }).press("Enter");
  const savedHandle = `${handle}-live`;
  await page.getByLabel("Title", { exact: true }).fill("Seasonal links");
  await page.getByLabel("Handle", { exact: true }).fill(savedHandle);
  const patches: string[] = [];
  page.on("request", request => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname.startsWith("/api/admin/menus/")) patches.push(request.url());
  });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Changes saved.", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Seasonal links");
  await expect(page.getByLabel("Handle", { exact: true })).toHaveValue(savedHandle);
  const roots = page.getByRole("list", { name: "Menu items", exact: true });
  await expect(roots.locator(":scope > li")).toHaveCount(2);
  await expect(roots.locator(":scope > li").first()).toHaveAttribute("aria-label", "Journal");
  const catalog = roots.getByRole("listitem", { name: "Shop All", exact: true });
  await expect(catalog.getByRole("list", { name: "Items under Shop All" }).getByRole("listitem", { name: "Our story" })).toBeVisible();
  await expect(story.getByRole("list", { name: "Items under Our story" }).getByRole("listitem", { name: "Sale" })).toBeVisible();
  expect(patches).toHaveLength(1);
  await screenshot(page, "tree");

  const response = await page.request.post(`${ENGINE}/api/2026-10/graphql.json`, {
    headers: { "X-Shopify-Storefront-Access-Token": loadFixture().storefrontToken },
    data: { variables: { handle: savedHandle }, query: `query Navigation($handle: String!) {
      shop { primaryDomain { url } }
      menu(handle: $handle) { items { title url items { title url items { title url } } } }
    }` },
  });
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  const origin = new URL(body.data.shop.primaryDomain.url).origin;
  expect(body.data.menu.items).toEqual([
    { title: "Journal", url: "https://journal.example.com/", items: [] },
    { title: "Shop All", url: `${origin}/collections/all`, items: [
      { title: "Our story", url: `${origin}/pages/about-archway`, items: [
        { title: "Sale", url: `${origin}/collections/sale-items` },
      ] },
    ] },
  ]);
});

test("a stale save shows the engine conflict and keeps the local edit", async ({ page }) => {
  const handle = `footer-navigation-${Date.now()}`;
  await createMenu(page, "Footer navigation", handle);
  const menuId = new URL(page.url()).pathname.split("/").at(-1);
  await page.getByRole("button", { name: "Edit Shop All" }).click();
  const edit = page.getByRole("form", { name: "Edit menu item" });
  await edit.getByLabel("Label", { exact: true }).fill("Customer care");
  await edit.getByLabel("Link type").click();
  await page.getByRole("option", { name: "Customer account", exact: true }).click();
  await edit.getByRole("button", { name: "Done" }).click();
  await stayOnPage(page, () => page.getByRole("link", { name: "Menus", exact: true }).last().click());
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Search Commerce" });
  await search.getByRole("combobox").fill("Menus");
  await stayOnPage(page, () => search.getByRole("combobox").press("Enter"));
  await expect(search).toBeVisible();
  await page.keyboard.press("Escape");
  await stayOnPage(page, () => page.evaluate(() => history.back()));
  await expect(page.getByRole("listitem", { name: "Customer care" })).toBeVisible();
  const concurrent = await page.request.patch(`/api/admin/menus/${menuId}`, {
    data: { expectedVersion: 1, title: "Customer navigation" },
  });
  expect(concurrent.status()).toBe(200);
  expect((await concurrent.json()).version).toBe(2);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Version conflict. The current version is 2" })).toBeVisible();
  await expect(page.getByRole("listitem", { name: "Customer care" })).toBeVisible();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Footer navigation");
  await screenshot(page, "conflict");
});

test("a deleted destination is visible, and removing its branch requires confirmation", async ({ page }) => {
  const suffix = Date.now();
  const createdPage = await page.request.post("/api/admin/pages", {
    data: { title: "Retired page", handle: `retired-${suffix}` },
  });
  expect(createdPage.status()).toBe(201);
  const target = await createdPage.json();
  const createdMenu = await page.request.post("/api/admin/menus", { data: {
    title: "Archived links", handle: `archived-${suffix}`,
    items: [
      { title: "About", type: "PAGE", resourceId: `gid://shopify/Page/${target.legacyId}`, items: [
        { title: "All collections", type: "COLLECTIONS" },
      ] },
      { title: "Home", type: "FRONTPAGE" },
    ],
  } });
  expect(createdMenu.status()).toBe(201);
  const menu = await createdMenu.json();
  const removedPage = await page.request.delete(`/api/admin/pages/${target.id}`, { data: { expectedVersion: target.version } });
  expect(removedPage.status()).toBe(200);
  await page.goto(`/content/menus/${menu.id}`);
  const about = page.getByRole("listitem", { name: "About", exact: true });
  await expect(about.getByText(/Broken link/)).toBeVisible();
  const remove = page.getByRole("button", { name: "Remove About" });
  await remove.click();
  const confirm = page.getByRole("dialog", { name: "Remove menu item" });
  await expect(confirm).toContainText("and all its children");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(about.getByRole("listitem", { name: "All collections" })).toBeVisible();
  await remove.click();
  await confirm.getByRole("button", { name: "Remove item" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Changes saved.", { exact: true })).toBeVisible();
  await page.reload();
  const items = page.getByRole("list", { name: "Menu items" }).getByRole("listitem");
  await expect(items).toHaveCount(1);
  await expect(items).toHaveAttribute("aria-label", "Home");
  await page.getByRole("button", { name: "Delete menu" }).click();
  await page.getByRole("dialog", { name: "Delete Archived links?" }).getByRole("button", { name: "Delete menu" }).click();
  await expect(page).toHaveURL(/\/content\/menus$/, { timeout: 45_000 });
  expect((await page.request.get(`/api/admin/menus/${menu.id}`)).status()).toBe(404);
});
