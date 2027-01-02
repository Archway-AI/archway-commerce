import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { engine, ENGINE, freshPaidOrder, idOf, loadFixture, openSettings, SHOTS_DIR, signIn, stripePaidOrder } from "./helpers.ts";

const CONTROL = `http://127.0.0.1:${Number(new URL(ENGINE).port) + 100}`;
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function captureModes(page: Page, slug: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  for (const mode of ["light", "dark"] as const) {
    await page.evaluate((m) => {
      document.documentElement.dataset.dsMode = m;
      document.documentElement.style.colorScheme = m;
    }, mode);
    for (const [width, height] of [[1440, 900], [1280, 900]] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({ path: path.join(SHOTS_DIR, `${slug}-${width}-${mode}.png`), fullPage: false });
    }
  }
  await page.evaluate(() => {
    document.documentElement.dataset.dsMode = "light";
    document.documentElement.style.colorScheme = "light";
  });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("Product editing, inventory and order management", () => {
  test("1. Product Editor MEDIA: immediate save vs Save/Discard scope, Featured reorder, and attachment error not clobbered", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 8);
    const created = await engine(request, fx.keys.owner, fx.orgId, "post", "/products", {
      title: `Media Parity ${tag}`,
      handle: `media-parity-${tag}`,
      variants: [{ priceMinor: 2500, sku: `MP-${tag}` }],
    });
    expect(created.status).toBe(201);
    const productId = idOf(created.json, "id");

    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${productId}`);
    const main = page.getByRole("main");

    await expect(main.getByTestId("media-save-scope")).toContainText("Media changes save immediately");

    // Make title dirty so SaveBar appears with explicit scope note
    const titleInput = main.locator("#product-title");
    await titleInput.fill(`Dirty Title ${tag}`);
    await expect(main.getByTestId("save-bar")).toBeVisible();
    await expect(main.getByTestId("save-bar-note")).toContainText("Media saves immediately");

    // Add 2 images by URL while title is dirty
    await main.getByRole("button", { name: "Add from URL" }).click();
    await main.getByLabel("Image URL").fill("https://cdn.example.com/first.png");
    await main.getByRole("button", { name: "Add", exact: true }).click();
    await expect(main.getByTestId("media-tile")).toHaveCount(1);
    await expect(main.getByTestId("featured-media-badge")).toHaveText("Featured");

    await main.getByRole("button", { name: "Add from URL" }).click();
    await main.getByLabel("Image URL").fill("https://cdn.example.com/second.png");
    await main.getByRole("button", { name: "Add", exact: true }).click();
    await expect(main.getByTestId("media-tile")).toHaveCount(2);

    // Edit alt text on image 2 and move image 2 earlier so it becomes Featured
    const alt2 = main.getByLabel("Alt text for image 2");
    await alt2.fill("Studio back view");
    await alt2.blur();
    await expect(main.getByText("Saved product media.")).toBeVisible();

    await main.getByLabel("Move image 2 earlier").click();
    await expect(main.getByLabel("Alt text for image 1")).toHaveValue("Studio back view");

    await captureModes(page, "01-product-media-dirty");

    // Discard dirty title: title reverts, persisted media survives!
    await main.getByTestId("save-bar").getByRole("button", { name: "Discard" }).click();
    await expect(main.getByTestId("save-bar")).toHaveCount(0);
    await expect(titleInput).toHaveValue(`Media Parity ${tag}`);
    await expect(main.getByTestId("media-tile")).toHaveCount(2);
    await expect(main.getByLabel("Alt text for image 1")).toHaveValue("Studio back view");

    // Reload to prove media persisted while discarded title did not
    await page.reload();
    await expect(titleInput).toHaveValue(`Media Parity ${tag}`);
    await expect(main.getByTestId("media-tile")).toHaveCount(2);
    await expect(main.getByLabel("Alt text for image 1")).toHaveValue("Studio back view");

    // Simulate upload succeeding while PUT /products/:id/media attachment fails -> error must NOT be clobbered and tiles must revert
    await page.route(`**/api/admin/products/${productId}/media`, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Attachment policy refused" }) }),
    );
    await main.getByLabel("Upload product media").setInputFiles({
      name: "reject.png",
      mimeType: "image/png",
      buffer: TINY_PNG,
    });
    const alert = main.getByTestId("detail-layout").getByRole("alert");
    await expect(alert).toContainText("Attachment policy refused");
    await expect(main.getByText(/^Uploaded and saved/)).toHaveCount(0);
    await expect(main.getByTestId("media-tile")).toHaveCount(2);
    await page.unroute(`**/api/admin/products/${productId}/media`);
  });

  test("2. Product Editor VARIANTS: 2D Color x Size, filtering, grouping, bulk edit isolation, and variant mediaId picker", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 8);
    const created = await engine(request, fx.keys.owner, fx.orgId, "post", "/products", {
      title: `2D Jacket ${tag}`,
      handle: `jacket-2d-${tag}`,
      variants: [{ priceMinor: 4000, sku: `JK-${tag}` }],
    });
    expect(created.status).toBe(201);
    const productId = idOf(created.json, "id");

    // Attach 2 product images via API
    const mediaPut = await request.put(`${ENGINE}/admin/v1/orgs/${fx.orgId}/products/${productId}/media`, {
      headers: { authorization: `Bearer ${fx.keys.owner}`, "content-type": "application/json" },
      data: {
        media: [
          { originalSource: "https://cdn.example.com/black-jacket.png", alt: "Black photo" },
          { originalSource: "https://cdn.example.com/cream-jacket.png", alt: "Cream photo" },
        ],
        replace: true,
      },
    });
    expect(mediaPut.status()).toBe(200);

    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${productId}`, { waitUntil: "networkidle" });
    const main = page.getByRole("main");

    // Add 2D options: Color (Black, Cream) x Size (S, M)
    await main.getByRole("button", { name: "Add options like size or color" }).click();
    await main.getByLabel("Option 1 name").fill("Color");
    await main.getByLabel("Add value for Color").fill("Black, Cream");
    await main.getByLabel("Add value for Color").press("Enter");

    await main.getByRole("button", { name: "Add another option" }).click();
    await main.getByLabel("Option 2 name").fill("Size");
    await main.getByLabel("Add value for Size").fill("S, M");
    await main.getByLabel("Add value for Size").press("Enter");

    const grid = main.getByTestId("variant-grid");
    for (const v of ["Black / S", "Black / M", "Cream / S", "Cream / M"]) {
      await expect(grid).toContainText(v);
    }

    // Filter to Color = Black, select visible, bulk edit prices & SKUs
    await main.getByLabel("Filter by Color").selectOption("Black");
    await expect(grid).toContainText("Black / S");
    await expect(grid).not.toContainText("Cream / S");

    await main.getByLabel("Select all variants").check();
    await main.getByRole("button", { name: "Edit prices" }).click();
    await main.getByLabel("Bulk price").fill("55.00");
    await main.getByRole("button", { name: "Apply" }).click();

    await main.getByRole("button", { name: "Edit SKUs" }).click();
    await main.getByLabel("Bulk sku").fill("BLK-");
    await main.getByRole("button", { name: "Apply" }).click();

    // Clear filter and verify Cream variants preserved original 40.00 price
    await main.getByRole("button", { name: "Clear filters" }).click();
    await expect(main.getByLabel("Grid price for Black / S")).toHaveValue("55.00");
    await expect(main.getByLabel("Grid price for Black / M")).toHaveValue("55.00");
    await expect(main.getByLabel("Grid price for Cream / S")).toHaveValue("40.00");
    await expect(main.getByLabel("Grid price for Cream / M")).toHaveValue("40.00");

    // Group by Color
    await main.getByLabel("Group variants by").selectOption("Color");
    await expect(main.getByTestId("variant-group-row")).toHaveCount(2);

    // Assign image to Black / S via variant image picker
    await main.getByRole("button", { name: "Black / S", exact: true }).click();
    const assignBtn = main.getByRole("button", { name: "Assign image Black photo to Black / S" });
    await assignBtn.click();
    await expect(assignBtn).toHaveAttribute("aria-pressed", "true");

    // Save and reload to verify persistence
    await main.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(main.getByText("Saved product changes.")).toBeVisible();

    await captureModes(page, "02-product-2d-variants");

    await page.reload();
    await expect(main.getByLabel("Grid price for Black / S")).toHaveValue("55.00");
    await expect(main.getByLabel("Grid price for Cream / S")).toHaveValue("40.00");
    await expect(main.getByLabel("Grid SKU for Black / S")).toHaveValue("BLK-1");
    await expect(main.getByRole("button", { name: "Assign image Black photo to Black / S" })).toHaveAttribute("aria-pressed", "true");
  });

  test("3. Location-scoped inventory edits in Product Editor: 2 locations + unavailable stock without clobbering", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 8);
    const locs = await engine(request, fx.keys.owner, fx.orgId, "get", "/locations");
    const defaultLoc = (locs.json.locations as { id: string; name: string; isDefault: boolean }[]).find((l) => l.isDefault)!;
    const secondLocRes = await engine(request, fx.keys.owner, fx.orgId, "post", "/locations", {
      name: `West Hub ${tag}`,
      fulfillsOnlineOrders: true,
      address: { countryCode: "US" },
    });
    expect(secondLocRes.status).toBe(201);
    const secondLocId = (secondLocRes.json?.location?.id ?? secondLocRes.json?.id) as string;

    const prod = await engine(request, fx.keys.owner, fx.orgId, "post", "/products", {
      title: `Multi-Loc Board ${tag}`,
      handle: `multi-loc-${tag}`,
      variants: [
        {
          priceMinor: 9500,
          sku: `MLB-${tag}`,
          inventoryTracked: true,
          inventoryQuantities: [
            { locationId: defaultLoc.id, availableQuantity: 10 },
            { locationId: secondLocId, availableQuantity: 15 },
          ],
        },
      ],
    });
    expect(prod.status).toBe(201);
    const productId = idOf(prod.json, "id");
    const detail = await engine(request, fx.keys.owner, fx.orgId, "get", `/products/${productId}`);
    const variantId = (detail.json.variants as { id: string }[])[0]!.id;

    // Move 2 units at defaultLoc to damaged (unavailable) so unavailable stock is nonzero
    const moveRes = await engine(request, fx.keys.owner, fx.orgId, "post", "/inventory/moves", {
      reason: "correction",
      changes: [{
        quantity: 2,
        from: { inventoryItemId: variantId, locationId: defaultLoc.id, name: "available" },
        to: { inventoryItemId: variantId, locationId: defaultLoc.id, name: "damaged" },
      }],
    });
    expect(moveRes.status).toBeLessThan(300);

    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${productId}`);
    const main = page.getByRole("main");

    const locTable = main.getByTestId("variant-location-inventory");
    await expect(locTable).toBeVisible();
    await expect(locTable).toContainText(defaultLoc.name);
    await expect(locTable).toContainText(`West Hub ${tag}`);

    const loc1OnHand = main.getByLabel(`On hand at ${defaultLoc.name} for Default Title`);
    const loc2OnHand = main.getByLabel(`On hand at West Hub ${tag} for Default Title`);
    await expect(loc1OnHand).toHaveValue("10");
    await expect(loc2OnHand).toHaveValue("15");

    // Edit ONLY loc1 onHand from 10 -> 14 and save
    await loc1OnHand.fill("14");
    await main.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(main.getByText("Saved product changes.")).toBeVisible();

    await captureModes(page, "03-product-location-inventory");

    await page.reload();
    await expect(main.getByLabel(`On hand at ${defaultLoc.name} for Default Title`)).toHaveValue("14");
    await expect(main.getByLabel(`Available at ${defaultLoc.name} for Default Title`)).toHaveValue("12");
    await expect(main.getByLabel(`On hand at West Hub ${tag} for Default Title`)).toHaveValue("15");
    await expect(main.getByLabel(`Available at West Hub ${tag} for Default Title`)).toHaveValue("15");
  });

  test("4. Refund quote freshness guard: recalculating blocks Confirm while delayed or errored", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);

    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}/refund`);
    const main = page.getByRole("main");
    await expect(main.getByRole("button", { name: /Refund \$0\.00/ })).toBeDisabled();

    // Hold the next suggest response to test delayed in-flight recalculation
    let releaseDelayed!: () => void;
    const delayed = new Promise<void>((resolve) => { releaseDelayed = resolve; });
    let holdOnce = true;
    await page.route(`**/api/admin/orders/${order.id}/refunds/suggest`, async (route) => {
      if (holdOnce) {
        holdOnce = false;
        await delayed;
      }
      await route.continue();
    });

    const qtyInput = main.getByLabel(/Quantity of .* to refund/).first();
    await qtyInput.fill("1");
    await expect(main.getByTestId("refund-recalculating")).toBeVisible();
    await expect(main.getByRole("button", { name: /Recalculating/ })).toBeDisabled();

    releaseDelayed();
    await expect(main.getByTestId("refund-recalculating")).toHaveCount(0);
    const refundBtn = main.getByRole("button", { name: /^Refund \$22\.50$/ });
    await expect(refundBtn).toBeEnabled();

    await captureModes(page, "04-refund-quote-fresh");

    // Simulate quote error on next input change -> Confirm blocked!
    await page.unroute(`**/api/admin/orders/${order.id}/refunds/suggest`);
    await page.route(`**/api/admin/orders/${order.id}/refunds/suggest`, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Quote timed out" }) }),
    );
    await qtyInput.fill("2");
    await expect(main.getByTestId("refund-quote-error")).toBeVisible();
    await expect(main.getByRole("button", { name: /^Refund / })).toBeDisabled();

    // Retry after recovering -> enables Confirm, dialog Escape returns focus
    await page.unroute(`**/api/admin/orders/${order.id}/refunds/suggest`);
    await main.getByRole("button", { name: "Retry quote" }).click();
    const fullRefundBtn = main.getByRole("button", { name: /^Refund \$45\.00$/ });
    await expect(fullRefundBtn).toBeEnabled();
    await fullRefundBtn.click();
    await expect(page.getByRole("dialog")).toContainText("$45.00");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(fullRefundBtn).toBeFocused();
  });

  test("5. Orders cross-page sorting (21+ orders), saved views, and 1280px metric legibility", async ({ page, request }) => {
    const fx = loadFixture();
    // Create 20 additional orders with varying quantities so there are 22+ orders (> 1 page of 20)
    for (let i = 0; i < 20; i++) {
      const qty = (i % 4) + 1;
      await freshPaidOrder(request, fx, qty, i % 2 === 0 ? "A" : "B");
    }

    await signIn(page, fx.keys.owner);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/orders");

    // P2 check: zero metric label truncation at 1280px
    const truncatedCount = await page.evaluate(() => {
      const dts = Array.from(document.querySelectorAll('[data-testid="metrics-strip"] dt'));
      return dts.filter((el) => el.scrollWidth > el.clientWidth + 1).length;
    });
    expect(truncatedCount).toBe(0);

    // Sort by Total descending across pages
    const main = page.getByRole("main");
    await main.getByRole("button", { name: "Sort" }).click();
    await page.getByRole("menuitem", { name: /^Total/ }).click();
    await expect(page).toHaveURL(/sort=total_desc/);

    const readTotals = async () => {
      const cells = await main.locator("tbody tr td:nth-child(6)").allTextContents();
      return cells.map((t) => Number(t.replace(/[^0-9.]/g, "")));
    };
    const page1Totals = await readTotals();
    expect(page1Totals.length).toBe(20);
    expect(page1Totals[0]!).toBeGreaterThan(0);
    for (let i = 1; i < page1Totals.length; i++) {
      expect(page1Totals[i - 1]!).toBeGreaterThanOrEqual(page1Totals[i]!);
    }

    await captureModes(page, "05-orders-sorted");

    // Navigate to page 2 -> sort=total_desc preserved and page 2 starts <= page 1 last total!
    await main.getByRole("link", { name: /Next/i }).click();
    await expect(page).toHaveURL(/sort=total_desc/);
    await expect(page).toHaveURL(/cursor=/);
    const page2Totals = await readTotals();
    expect(page2Totals.length).toBeGreaterThanOrEqual(2);
    expect(page2Totals[0]!).toBeGreaterThan(0);
    expect(page1Totals.at(-1)!).toBeGreaterThanOrEqual(page2Totals[0]!);

    // Switching built-in tab preserves sort
    await main.getByRole("tab", { name: "Open" }).click();
    await expect(page).toHaveURL(/status=open/);
    await expect(page).toHaveURL(/sort=total_desc/);

    // Save sorted view and restore it
    await main.getByRole("button", { name: "Save as view" }).click();
    await main.getByLabel("View name").fill("Top open");
    await main.getByRole("button", { name: "Save", exact: true }).click();
    await expect(main.getByRole("tab", { name: "Top open" })).toBeVisible();
    await page.goto("/orders");
    await main.getByRole("tab", { name: "Top open" }).click();
    await expect(page).toHaveURL(/sort=total_desc/);
    await expect(page).toHaveURL(/status=open/);
  });

  test("6. Order Edit start/resume draft visibility and Back vs Discard behaviour", async ({ page, request }) => {
    const fx = loadFixture();
    const order = await freshPaidOrder(request, fx, 2, "A");

    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${order.id}/edit`);
    const main = page.getByRole("main");

    const banner = main.getByTestId("edit-draft-status");
    await expect(banner).toContainText("Edit draft started");
    await expect(banner).toHaveAttribute("data-draft-state", "started");

    await captureModes(page, "06-order-edit-started");

    // Click Back -> Order detail shows unfinished draft banner and Resume edit button
    await page.getByRole("banner").getByRole("link", { name: `Order #${order.number}` }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}$`));
    const openBanner = main.getByTestId("open-edit-draft-banner");
    await expect(openBanner).toBeVisible();
    const resumeLink = openBanner.getByRole("link", { name: "Resume edit" });
    await expect(resumeLink).toBeVisible();

    // Re-enter -> Resumed open edit draft banner!
    await resumeLink.click();
    await expect(banner).toContainText("Resumed open edit draft");
    await expect(banner).toHaveAttribute("data-draft-state", "resumed");

    // Discard -> confirm dialog deletes draft, Order detail no longer shows unfinished draft banner
    await main.getByRole("button", { name: "Discard" }).click();
    const discardDialog = page.getByRole("dialog", { name: "Discard edit draft?" });
    await expect(discardDialog).toBeVisible();
    await discardDialog.getByRole("button", { name: "Discard draft" }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}$`));
    await expect(main.getByTestId("open-edit-draft-banner")).toHaveCount(0);
    await expect(main.getByTestId("page-actions").getByRole("link", { name: "Edit", exact: true })).toBeVisible();
  });

  test("7. P2 polish: Escape/focus-return across menus, Settings return-arrow label, and expired-but-enabled gift card", async ({ page, request }) => {
    const fx = loadFixture();

    // Seed an expired-but-enabled gift card via API + loopback control helper
    const gcRes = await engine(request, fx.keys.owner, fx.orgId, "post", "/gift-cards", {
      initialValue: "40.00",
      note: "Expired parity check",
    });
    expect(gcRes.status).toBe(201);
    const gcId = idOf(gcRes.json, "giftCard", "id");
    const gcLast4 = (gcRes.json.giftCard as { lastCharacters: string }).lastCharacters;
    const expRes = await request.post(`${CONTROL}/expire-gift-card?id=${encodeURIComponent(gcId)}`);
    expect(expRes.status()).toBe(200);

    await signIn(page, fx.keys.owner);

    // 7a. Global search Escape + focus return
    const headerSearch = page.getByRole("button", { name: "Search store", exact: true });
    await headerSearch.click();
    const searchBox = page.getByRole("searchbox", { name: "Search store" });
    await expect(searchBox).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await expect(searchBox).toHaveCount(0);
    await expect(headerSearch).toBeFocused();

    // 7b. Orders list controls (Add filter, Sort) Escape + focus return
    await page.goto("/orders");
    const filterBtn = page.getByRole("button", { name: "Add filter" });
    await filterBtn.click();
    await page.keyboard.press("Escape");
    await expect(filterBtn).toBeFocused();

    const sortBtn = page.getByRole("button", { name: "Sort" });
    await sortBtn.click();
    await page.keyboard.press("Escape");
    await expect(sortBtn).toBeFocused();

    // 7c. Order detail More actions Escape + focus return
    await page.goto(`/orders/${fx.plainOrder.id}`);
    const moreBtn = page.getByRole("button", { name: "More actions" });
    await moreBtn.click();
    await page.keyboard.press("Escape");
    await expect(moreBtn).toBeFocused();

    // 7d. Discounts Create discount menu Escape + focus return
    await page.goto("/discounts");
    const createDisc = page.getByRole("button", { name: /Create discount/ });
    await createDisc.click();
    await page.keyboard.press("Escape");
    await expect(createDisc).toBeFocused();

    // 7e. Settings return-arrow explicit accessible name returns to originating page (/discounts)
    await openSettings(page);
    const backToAdmin = page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Back to admin", exact: true });
    await expect(backToAdmin).toBeVisible();
    await captureModes(page, "07-settings-return");
    await backToAdmin.click();
    await expect(page).toHaveURL(/\/discounts$/);

    // 7f. Expired-but-enabled gift card shows Expired badge and filters under Expired
    await page.goto("/gift-cards");
    const expiredRow = page.locator("tbody tr", { hasText: gcLast4 });
    await expect(expiredRow).toContainText("Expired");
    await expect(expiredRow).not.toContainText("Enabled");
    await captureModes(page, "07-gift-cards-expired");

    await page.goto("/gift-cards?enabled=expired");
    await expect(page.locator("tbody tr", { hasText: gcLast4 })).toBeVisible();
  });
});
