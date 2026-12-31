// ADMINPARITY3 acceptance: register items 16 (product activity), 20 (shared dialogs and menus) and 21 (shared index tables),
// proved at 1440x900 and 1280x900, with a narrow 390 px check where placement matters. Screenshots go to E2E_SHOTS_DIR.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { engine, idOf, loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

const WIDTHS = [[1440, 900], [1280, 900]] as const;

async function shots(page: Page, slug: string, sizes: readonly (readonly [number, number])[] = WIDTHS) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${slug}-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function inViewport(page: Page, el: Locator) {
  const box = await el.boundingBox();
  const vp = page.viewportSize()!;
  expect(box, "element is laid out").not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(vp.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(vp.height);
}

const activeTag = (page: Page) => page.evaluate(() => document.activeElement?.tagName ?? "");

async function newProduct(request: Parameters<typeof engine>[0], tag: string) {
  const fx = loadFixture();
  const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/products", {
    title: `Activity Board ${tag}`, handle: `activity-board-${tag}`, variants: [{ priceMinor: 2500, options: [{ name: "Size", value: "S" }] }],
  });
  expect(made.status, JSON.stringify(made.json)).toBe(201);
  return idOf(made.json, "id");
}

test.describe("ADMINPARITY3 item 16: Product > View activity", () => {
  test("opens scoped history over the editor, keeps unsaved edits, and lists a saved edit but not a discarded one", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 7);
    const productId = await newProduct(request, tag);
    const detail = await request.get(`${process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4751"}/admin/v1/orgs/${fx.orgId}/products/${productId}`, { headers: { authorization: `Bearer ${fx.keys.owner}` } });
    const d = await detail.json() as { version: number; variants: { id: string; version: number }[] };
    const v = d.variants[0]!;
    const patch = (p: string, body: unknown) => request.patch(`${process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4751"}/admin/v1/orgs/${fx.orgId}${p}`, {
      headers: { authorization: `Bearer ${fx.keys.staff}`, "content-type": "application/json" }, data: body,
    });
    expect((await patch(`/variants/${v.id}`, { expectedVersion: v.version, priceMinor: 2700 })).status()).toBe(200);
    // A stale edit: asked, then refused when it runs. It is listed as failed.
    expect((await patch(`/products/${productId}`, { expectedVersion: d.version + 5, title: "Stale" })).status()).toBe(409);

    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${productId}`);
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await title.fill(`Unsaved ${tag}`);

    const more = page.getByRole("button", { name: "More", exact: true });
    await more.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "View activity" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Product activity" });
    await expect(dialog).toBeVisible();
    const rows = dialog.getByTestId("product-activity-table").locator("tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Updated product");
    await expect(rows.nth(0)).toContainText("Failed");
    await expect(rows.nth(1)).toContainText("Changed price");
    await expect(rows.nth(1)).toContainText("Variant: S");
    await expect(rows.nth(1)).toContainText("$25.00 → $27.00");
    await expect(rows.nth(1)).toContainText("Staff");
    await expect(rows.nth(2)).toContainText("Created product");
    await expect(dialog).not.toContainText("cm.");
    await shots(page, "16-product-activity");
    await page.setViewportSize({ width: 390, height: 844 });
    await inViewport(page, dialog);
    await page.screenshot({ path: path.join(SHOTS_DIR, "16-product-activity-390.png") });
    await page.setViewportSize({ width: 1440, height: 900 });

    // Escape closes it, focus returns to More actions, and the unsaved title is still there.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(more).toBeFocused();
    await expect(title).toHaveValue(`Unsaved ${tag}`);

    // Discard: nothing is sent, so nothing new is listed.
    await page.getByRole("button", { name: "Discard" }).first().click();
    const discardConfirm = page.getByRole("dialog").filter({ hasText: /discard/i });
    if (await discardConfirm.count()) await discardConfirm.getByRole("button", { name: /discard/i }).last().click();
    await expect(title).toHaveValue(`Activity Board ${tag}`);
    await more.click();
    await page.getByRole("menuitem", { name: "View activity" }).click();
    await expect(rows).toHaveCount(3);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();

    // Save: the committed edit is listed first, by the owner, with the field it changed.
    await title.fill(`Saved ${tag}`);
    await page.getByRole("button", { name: "Save", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: `Saved ${tag}` })).toBeVisible();
    await more.click();
    await page.getByRole("menuitem", { name: "View activity" }).click();
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(0)).toContainText("Updated product");
    await expect(rows.nth(0)).toContainText("Title");
    await expect(rows.nth(0)).toContainText("Saved");
    await shots(page, "16-product-activity-after-save");
  });

  test("a failed load says so and recovers with Try again", async ({ page, request }) => {
    const fx = loadFixture();
    const productId = await newProduct(request, Math.random().toString(36).slice(2, 7));
    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${productId}`);
    await page.route("**/api/admin/products/*/activity", (r) => r.abort());
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "View activity" }).click();
    const dialog = page.getByRole("dialog", { name: "Product activity" });
    const failure = page.getByRole("dialog", { name: "Activity could not load" });
    await expect(failure.getByRole("alert")).toContainText("could not be loaded");
    await shots(page, "16-product-activity-error");
    await page.unroute("**/api/admin/products/*/activity");
    await failure.getByRole("button", { name: "Try again" }).click();
    await expect(dialog.getByTestId("product-activity-table").locator("tbody tr")).toHaveCount(1);
  });
});

test.describe("ADMINPARITY3 item 20: shared dialogs, menus and keyboard", () => {
  test("More actions: arrow keys, Escape and click-away, focus return, and placement at 1440, 1280 and 390", async ({ page, request }) => {
    const fx = loadFixture();
    const productId = await newProduct(request, Math.random().toString(36).slice(2, 7));
    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${productId}`);
    const more = page.getByRole("button", { name: "More", exact: true });
    for (const [w, h] of [...WIDTHS, [390, 844]] as const) {
      await page.setViewportSize({ width: w, height: h });
      await more.focus();
      await page.keyboard.press("Enter");
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await inViewport(page, menu);
      // Radix focuses the menu or its first item on a keyboard open; ArrowDown then moves between items.
      await page.keyboard.press("ArrowDown");
      const first = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
      expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).toBe("menuitem");
      await page.keyboard.press("ArrowDown");
      expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).toBe("menuitem");
      await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? "")).not.toBe(first);
      await page.screenshot({ path: path.join(SHOTS_DIR, `20-more-actions-menu-${w}.png`) });
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await expect(more).toBeFocused();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await more.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await inViewport(page, page.getByRole("menu"));
    await expect(page.getByRole("menu")).toBeFocused();
    await page.mouse.click(5, 450);
    await expect(page.getByRole("menu")).toBeHidden();

    // Destructive hierarchy: Delete is styled as destructive; its confirm focuses the safe choice first.
    await more.click();
    await page.getByRole("menuitem", { name: "Delete product" }).click();
    const confirm = page.getByRole("dialog");
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(confirm.getByRole("button", { name: "Cancel" })).not.toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    expect(await confirm.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(confirm).toBeHidden();
    // Focus goes back to the menu's button, not to the page.
    await expect(more).toBeFocused();
  });

  test("a long menu fits a short narrow window and scrolls to its last item", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/orders");
    await page.setViewportSize({ width: 390, height: 500 });
    const tools = page.getByRole("button", { name: "Search, filters and totals" });
    await expect(tools).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("group", { name: "Order tasks", exact: true })).toBeVisible();
    await tools.click();
    await page.getByRole("button", { name: "Choose columns" }).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await inViewport(page, menu);
    const last = menu.getByRole("menuitemcheckbox", { name: "Tags" });
    await last.scrollIntoViewIfNeeded();
    await inViewport(page, last);
    await page.screenshot({ path: path.join(SHOTS_DIR, "20-columns-menu-390x500.png") });
    await page.keyboard.press("Escape");
  });
});

test.describe("ADMINPARITY3 item 21: shared index tables at 1440 and 1280", () => {
  test("density, overflow, status, sort, range and selection scope on Orders", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const measures: Record<string, unknown> = {};
    for (const [w, h] of WIDTHS) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto("/orders");
      const table = page.getByTestId("index-orders");
      await expect(table.locator("tbody tr").first()).toBeVisible();
      measures[w] = await page.evaluate(() => {
        const t = document.querySelector('[data-testid="index-orders"]')!;
        const head = t.querySelector("thead tr")!.getBoundingClientRect().height;
        const row = t.querySelector("tbody tr")!.getBoundingClientRect().height;
        const scroller = t.querySelector(".overflow-x-auto")!;
        const clipped = [...document.querySelectorAll("main *")].filter((el) => !el.classList.contains("sr-only") && el.children.length === 0 && el.textContent?.trim() && getComputedStyle(el).overflow === "hidden" && el.scrollWidth > el.clientWidth + 1 && !el.getAttribute("title")).map((el) => el.textContent!.trim());
        return { headerPx: head, rowPx: row, pageOverflows: document.documentElement.scrollWidth > window.innerWidth, tableScrolls: scroller.scrollWidth > scroller.clientWidth, clippedWithoutTitle: clipped };
      });
      const m = measures[w] as { pageOverflows: boolean; clippedWithoutTitle: string[] };
      expect(m.pageOverflows, `the page itself does not scroll sideways at ${w}`).toBe(false);
      expect(m.clippedWithoutTitle, `no label is clipped without its full text at ${w}`).toEqual([]);
      const packed = table.getByRole("row", { name: /Select order #1002 / }).getByRole("cell", { name: "Pack", exact: true });
      await expect(packed).toBeVisible();
      await expect(packed.locator('span[aria-hidden="true"]')).toBeVisible();
      await shots(page, "21-orders-index", [[w, h]]);
    }
    mkdirSync(SHOTS_DIR, { recursive: true });
    writeFileSync(path.join(SHOTS_DIR, "21-orders-measures.json"), JSON.stringify(measures, null, 2));

    // The strip's date range is not a filter: All stays selected and nothing offers to save it as a view.
    await page.goto("/orders?range=7d");
    await expect(page.getByRole("navigation", { name: "Saved views" }).getByRole("link", { name: "All", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("button", { name: "Save as view" })).toHaveCount(0);

    // A server sort is shown on its column.
    await page.goto("/orders?sort=total_asc");
    await expect(page.getByRole("columnheader", { name: /Total/ })).toHaveAttribute("aria-sort", "ascending");

    // Selection scope: one row checks the header box halfway and the count says "on this page".
    await page.goto("/orders");
    const table = page.getByTestId("index-orders");
    await table.locator("tbody tr").first().getByRole("checkbox").check();
    await expect(table.getByRole("toolbar", { name: "Bulk actions" })).toContainText("1 selected on this page");
    if ((await table.locator("tbody tr").count()) > 1) {
      await expect(table.getByRole("checkbox", { name: "Select all rows" })).toBeChecked({ indeterminate: true });
    }
    await shots(page, "21-orders-selection");
  });

  test("shows cancellation consequences and undoes only the orders actually archived", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/orders");
    const rows = page.getByTestId("index-orders").locator("tbody tr");
    await rows.first().getByRole("checkbox").check();
    await rows.nth(1).getByRole("checkbox").check();
    await page.getByRole("button", { name: "More bulk actions" }).click();
    await page.getByText("Cancel orders", { exact: true }).first().click();
    await expect(page.getByRole("dialog")).toContainText("Items will be restocked. Refund payments separately. Active subscriptions will continue.");
    await page.keyboard.press("Escape");
    const calls: { action: string; ids: string[] }[] = [];
    await page.route("**/api/admin/orders/bulk-status", async route => {
      const body = route.request().postDataJSON();
      calls.push(body);
      await route.fulfill({ json: { action: body.action, updated: 1, ids: [body.ids[0]] } });
    });
    await page.getByRole("button", { name: "Archive orders", exact: true }).click();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[0]!.ids).toHaveLength(2);
    expect(calls[1]).toEqual({ action: "open", ids: [calls[0]!.ids[0]] });
  });

  test("a bulk action that gets no answer says so, keeps the selection and moves focus to the message", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/orders");
    const table = page.getByTestId("index-orders");
    await table.locator("tbody tr").first().getByRole("checkbox").check();
    await page.route("**/api/admin/orders/bulk-status", (r) => r.abort());
    await page.getByRole("button", { name: "Archive orders", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "did not get an answer" })).toBeVisible();
    await expect(table.locator("tbody tr").first().getByRole("checkbox")).toBeChecked();
    expect(await activeTag(page)).not.toBe("BODY");
    await shots(page, "21-orders-bulk-no-answer");
    await page.unroute("**/api/admin/orders/bulk-status");
  });

  test("filters by keyboard, saves a view once, and deletes it only after confirming", async ({ page }) => {
    const fx = loadFixture();
    const tag = `pv${Math.random().toString(36).slice(2, 6)}`;
    await signIn(page, fx.keys.owner);
    await page.goto("/orders");
    await page.getByRole("button", { name: "Add filter" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Tagged with" }).focus();
    await page.keyboard.press("Enter");
    const input = page.getByRole("textbox", { name: "Tagged with" });
    await expect(input).toBeFocused();
    await page.keyboard.type(tag);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`tag=${tag}`));
    await expect(page.getByText("No orders match")).toBeVisible();
    await expect(page.getByRole("link", { name: "Clear filters" })).toBeVisible();
    await shots(page, "21-orders-filter-empty");

    await page.getByRole("button", { name: "Save as view" }).click();
    const save = page.getByRole("button", { name: "Save view", exact: true });
    await expect(save).toBeDisabled();
    await page.getByRole("textbox", { name: "Saved view" }).fill(`View ${tag}`);
    let posts = 0;
    await page.route("**/api/views", async (r) => {
      if (r.request().method() === "POST") { posts += 1; await new Promise((f) => setTimeout(f, 400)); }
      await r.continue();
    });
    await save.click();
    await page.getByRole("button", { name: /Sav/ }).last().click({ force: true }).catch(() => {});
    await expect(page.getByRole("navigation", { name: "Saved views" }).getByRole("link", { name: `View ${tag}` })).toBeVisible();
    expect(posts).toBe(1);
    await page.unroute("**/api/views");

    // Delete asks first; a failed delete says so and keeps the view.
    await page.getByRole("button", { name: `Delete view View ${tag}` }).click();
    const confirm = page.getByRole("dialog");
    await expect(confirm).toContainText(`Delete view View ${tag}?`);
    await page.setViewportSize({ width: 390, height: 844 });
    const box = await confirm.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(8);
    expect(box!.x + box!.width).toBeLessThanOrEqual(382);
    await page.screenshot({ path: path.join(SHOTS_DIR, "20-confirm-dialog-390.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("navigation", { name: "Saved views" }).getByRole("link", { name: `View ${tag}` })).toBeVisible();

    await page.route("**/api/views", (r) => (r.request().method() === "DELETE" ? r.fulfill({ status: 500, json: { error: "views store down" } }) : r.continue()));
    await page.getByRole("button", { name: `Delete view View ${tag}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete view" }).click();
    const notice = page.getByRole("status").filter({ hasText: "views store down" });
    await expect(notice).toBeVisible();
    await expect(notice.getByRole("button", { name: "Reload views" })).toBeEnabled();
    await expect(page.getByRole("navigation", { name: "Saved views" }).getByRole("link", { name: `View ${tag}` })).toBeVisible();
    await page.unroute("**/api/views");
    await page.getByRole("button", { name: `Delete view View ${tag}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete view" }).click();
    await expect(page.getByRole("navigation", { name: "Saved views" }).getByRole("link", { name: `View ${tag}` })).toHaveCount(0);
  });
});
