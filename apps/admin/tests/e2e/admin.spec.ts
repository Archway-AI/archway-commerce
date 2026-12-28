import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { customerTool, taxService, openDisclosure, menuColumn, openSettings, SHOTS_DIR } from "./helpers.ts";

type Fixture = {
  orgId: string;
  keys: { owner: string; staff: string; agent: string };
  plainOrder: { id: string; number: number };
  subOrder: { id: string; number: number };
  customerId: string;
  productId: string;
  variantAId: string;
  variantBId: string;
  contractId: string;
  pauseContractId: string;
  staffApprovalId: string;
  agentApprovalId: string;
};

const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-aux2-e2e-fixture.json";

function loadFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as Fixture;
}

async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff sign-in key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
}

async function dismissNextDevOverlay(page: Page) {
  const closeBadge = page.getByRole("button", { name: "Collapse issues badge" });
  if (await closeBadge.isVisible().catch(() => false)) {
    await closeBadge.click().catch(() => {});
  }
}

async function captureDesktopAndMobile(page: Page, name: string, url: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });

  // Leave the page first so a hash-only difference cannot keep the old scroll position.
  await page.goto("about:blank");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url, { waitUntil: "networkidle" });
  await dismissNextDevOverlay(page);
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-1440.png`), fullPage: false });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url, { waitUntil: "networkidle" });
  await dismissNextDevOverlay(page);
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-390.png`), fullPage: false });

  // Restore desktop viewport for subsequent interactions.
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("Archway Commerce Admin E2E", () => {
  test("sign-in validation, HttpOnly session cookie, shell nav by role, and sign-out", async ({
    page,
    context,
  }) => {
    const fx = loadFixture();

    // Unauthenticated visitors redirect to /sign-in.
    await page.goto("/");
    await expect(page).toHaveURL(/\/sign-in$/);

    // Invalid key shows error alert.
    await page.getByLabel("Staff sign-in key").fill("cmk_invalid_key_000");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Invalid, expired, or revoked staff key" }),
    ).toBeVisible();

    await expect(page.getByRole("button", { name: "Sign in" })).toBeDisabled();
    await page.getByLabel("Staff sign-in key").clear();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();

    // Sign in as Owner.
    await signIn(page, fx.keys.owner);

    // Cookie is HttpOnly and SameSite=Lax; raw key never leaks to browser storage or DOM.
    const cookies = await context.cookies();
    const sessionCookie = cookies.find((c) => c.name === "archway_admin_session");
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe("Lax");
    expect(sessionCookie?.value).not.toContain(fx.keys.owner);

    const leaked = await page.evaluate((secret) => {
      return (
        document.documentElement.innerHTML.includes(secret) ||
        JSON.stringify(window.localStorage).includes(secret)
      );
    }, fx.keys.owner);
    expect(leaked).toBe(false);

    await expect(menuColumn(page).getByRole("link", { name: /^Approvals/ })).toBeVisible();
    await expect(menuColumn(page).getByRole("link", { name: /^Approvals/ })).toHaveAttribute("href", "/approvals?status=pending");
    await openSettings(page);
    await expect(page.getByRole("link", { name: "People and access" })).toBeVisible();
    await expect(page.getByRole("link", { name: "People and access" })).toHaveAttribute("href", "/users");

    // Capture Home screenshots at 1440 and 390.
    await captureDesktopAndMobile(page, "home", "/");

    // Sign out through the account menu.
    await page.getByRole("button", { name: /Olive Owner/i }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in\?signed_out=1$/);
    await expect(page.getByRole("heading", { name: "Signed out" })).toBeVisible();

    // Staff sign-in hides owner-only nav entry and guards /keys.
    await signIn(page, fx.keys.staff);
    await page.goto("/settings");
    await expect(page.getByRole("link", { name: "People and access" })).toHaveCount(0);
    await page.goto("/keys");
    await expect(page.getByRole("alert").filter({ hasText: "Owner access required" })).toBeVisible();
  });

  test("index table: nav sub-items, search and filter chips, saved view per staff, column picker, bulk action", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    await page.goto("/orders");
    const nav = page.getByRole("navigation", { name: "Orders pages" });
    await expect(nav.getByRole("link", { name: "Drafts" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Abandoned checkouts" })).toBeVisible();
    await page.goto("/content/menus");
    const content = page.getByRole("navigation", { name: "Content pages" });
    for (const name of ["Pages", "Blog posts", "Menus", "Redirects"]) {
      await expect(content.getByRole("link", { name, exact: true })).toBeVisible();
    }

    // Two throwaway discounts to act on (cm.discount.create through the BFF, like the form).
    for (const code of ["BULKA10", "BULKB10"]) {
      const res = await page.request.post("/api/admin/discounts", {
        data: { active: true, title: code, method: "code", kind: "percentage", code, percentOff: 10 },
      });
      expect(res.ok()).toBe(true);
    }

    await page.goto("/discounts");
    const table = page.getByTestId("index-discounts");
    await expect(table.getByText("BULKA10")).toBeVisible();

    // Search narrows the list; a filter chip appears for a select filter.
    await table.getByRole("searchbox", { name: "Search" }).fill("BULK");
    await table.getByRole("searchbox", { name: "Search" }).press("Enter");
    await expect(page).toHaveURL(/q=BULK/);
    await expect(table.getByText("SAVE10")).toHaveCount(0);
    // "Add filter" is a menu and a select filter is the kit's Select (0e382f6d): both render their options in a portal outside the table.
    await table.getByLabel("Add filter").click();
    await page.getByRole("menu").getByRole("menuitem", { name: "Method" }).click();
    await table.getByRole("combobox", { name: "Method" }).click();
    await page.getByRole("option", { name: "Code", exact: true }).click();
    await table.getByRole("button", { name: "Apply" }).click();
    await expect(page).toHaveURL(/method=code/);
    await expect(table.getByRole("button", { name: "Remove filter Method" })).toBeVisible();

    // Save the filters as a view; it becomes a tab and survives a reload.
    await table.getByRole("button", { name: "Save as view" }).click();
    await table.getByLabel("View name").fill("Bulk codes");
    await table.getByRole("button", { name: "Save", exact: true }).click();
    await expect(table.getByRole("link", { name: "Bulk codes" })).toHaveAttribute("aria-current", "page");
    await page.goto("/discounts");
    await table.getByRole("link", { name: "Bulk codes" }).click();
    await expect(page).toHaveURL(/q=BULK/);
    await expect(table.getByText("BULKB10")).toBeVisible();

    // A second staff member does not see the first one's view.
    await signIn(page, fx.keys.staff);
    await page.goto("/discounts");
    await expect(page.getByTestId("index-discounts").getByRole("link", { name: "Bulk codes" })).toHaveCount(0);
    await signIn(page, fx.keys.owner);

    // Column picker hides a column.
    await page.goto("/discounts?q=BULK");
    await expect(table.getByRole("columnheader", { name: "How it applies" })).toBeVisible();
    // The column picker is a menu (in a portal) of checkboxes, each named by its column.
    await table.getByLabel("Add filter").click();
    await page.getByRole("menuitemcheckbox", { name: "Selection, columns and sorting" }).click();
    await table.getByLabel("Choose columns").click();
    await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "How it applies", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(table.getByRole("columnheader", { name: "How it applies" })).toHaveCount(0);

    // Select all on the page, then run the bulk delete (governed cm.discount.delete).
    await table.getByRole("checkbox", { name: "Select all rows" }).check();
    await expect(table.getByRole("toolbar", { name: "Bulk actions" })).toContainText("selected");
    // The bulk action asks in the kit's confirm dialog (0e382f6d), not the browser's confirm().
    await table.getByRole("button", { name: "More bulk actions" }).click();
    await page.getByRole("menuitem", { name: "Delete discounts" }).click();
    await page.getByRole("dialog", { name: "Delete discounts" }).getByRole("button", { name: "Delete discounts" }).click();
    await expect(page.getByRole("status").filter({ hasText: /done|approval/i })).toBeVisible();
    await expect(table.getByText("BULKA10")).toHaveCount(0);
    await expect(table.getByText("BULKB10")).toHaveCount(0);
    await expect(page.locator('[data-archway-action="cm.discount.create"]').first()).toBeVisible();
  });

  test("home: date-range picker and sales, orders, sessions and conversion cards", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    for (const label of ["Sales", "Orders", "Visits", "Visits that buy"]) {
      await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
    }
    const picker = page.getByLabel("Date range");
    await expect(picker).toHaveText(/Last 7 days/);
    await picker.click();
    await page.getByRole("option", { name: "Last 30 days" }).click();
    await expect(page).toHaveURL(/range=30d/);
    await expect(picker).toHaveText(/Last 30 days/);
    // The seeded shop has orders, so the setup guide is hidden.
    await expect(page.getByTestId("setup-guide")).toHaveCount(0);

    // Home stays within a 320 px phone viewport without horizontal overflow.
    await page.setViewportSize({ width: 320, height: 640 });
    const widths = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(widths.scroll).toBeLessThanOrEqual(widths.viewport);
  });

  test("orders: list, detail, governed refund, and cancelSubscription checkbox only on subscription orders", async ({
    page,
  }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Orders list + screenshots.
    await page.goto("/orders");
    await expect(page.getByRole("heading", { name: "Orders" })).toBeVisible();
    await expect(page.getByRole("link", { name: String(fx.plainOrder.number), exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: String(fx.subOrder.number), exact: true })).toBeVisible();
    await captureDesktopAndMobile(page, "orders-list", "/orders");

    // Plain order detail: no subscription checkbox, refund works end-to-end.
    await page.goto(`/orders/${fx.plainOrder.number}`);
    await expect(page.getByRole("heading", { name: `${fx.plainOrder.number}` })).toBeVisible();
    // The order header includes Refund, More actions and record navigation.
    await expect(page.getByTestId("page-actions").getByRole("link", { name: "Refund", exact: true })).toBeVisible();
    await expect(page.getByLabel("Next record").filter({ visible: true })).toBeVisible();
    await page.getByTestId("page-actions").getByRole("button", { name: "More actions" }).click();
    await expect(page.getByRole("menuitem", { name: "Cancel order" }).and(page.locator('[data-archway-action="cm.order.cancel"]'))).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel(/Also cancel the subscription/i)).toHaveCount(0);

    // Follow Refund, select items or enter an amount, then confirm.
    // The test engine gives the plain order an open dispute (scripts/e2e-engine.mjs). Since 236b0f46 the engine refuses a refund on a disputed payment,
    // so the refund is refused, nothing is refunded, and the page stays on the refund with the engine's reason.
    await page.getByTestId("page-actions").getByRole("link", { name: "Refund", exact: true }).click();
    await expect(page).toHaveURL(/\/orders\/[^/]+\/refund$/);
    await page.getByRole("textbox", { name: "Refund amount" }).fill("10.00");
    await page.getByRole("textbox", { name: "Reason for refund" }).fill("partial_customer_request");
    await page.getByRole("button", { name: "Refund $10.00" }).click();
    await page.getByRole("dialog", { name: "Confirm refund" }).getByRole("button", { name: "Refund $10.00" }).click();
    await expect(page.getByText("No Stripe charge is available for the remaining refund.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/orders/${fx.plainOrder.id}/refund$`));

    // An order with no dispute still refunds end to end, and lands back on the order.
    await page.goto(`/orders/${fx.subOrder.id}/refund`);
    await page.getByRole("textbox", { name: "Refund amount" }).fill("10.00");
    await page.getByRole("textbox", { name: "Reason for refund" }).fill("partial_customer_request");
    await page.getByRole("button", { name: "Refund $10.00" }).click();
    await page.getByRole("dialog", { name: "Confirm refund" }).getByRole("button", { name: "Refund $10.00" }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${fx.subOrder.id}$`));
    await expect(page.getByText("Refund succeeded").or(page.getByText("Refund pending")).first()).toBeVisible();

    // Subscription-linked order detail: checkbox shows and sends cancelSubscription: true.
    await page.goto(`/orders/${fx.subOrder.number}`);
    await expect(page.getByRole("heading", { name: `${fx.subOrder.number}` })).toBeVisible();
    await page.getByTestId("page-actions").getByRole("button", { name: "More actions" }).click();
    // The More actions menu renders in a portal, outside page-actions.
    await page.getByRole("menu").getByRole("menuitem", { name: "Cancel order" }).click();
    const cancelSubCheckbox = page.getByLabel(/Also cancel the subscription/i);
    await expect(cancelSubCheckbox).toBeVisible();
    await page.goto(`/orders/${fx.subOrder.number}#cancel`);

    let capturedCancelPayload: Record<string, unknown> | null = null;
    await page.route(`**/api/admin/orders/${fx.subOrder.id}/cancel`, async (route) => {
      capturedCancelPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.continue();
    });

    await cancelSubCheckbox.check();
    await page.getByRole("dialog", { name: "Cancel order" }).getByRole("button", { name: "Cancel order" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Order #" })).toHaveText(
      `Order #${fx.subOrder.number} cancelled. Check the linked subscription for its current status.`,
    );
    const subscription = await page.request.get(`/api/admin/subscription-contracts/${fx.contractId}`);
    expect(subscription.status()).toBe(200);
    expect(await subscription.json()).toMatchObject({ id: fx.contractId, status: "cancelled" });
    // The engine requires restock and by (the staff name).
    expect(capturedCancelPayload).toEqual({ reason: "customer", restock: true, by: "Olive Owner", cancelSubscription: true });
  });

  test("products & inventory: list, create product, edit product + variant, and adjust stock", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Products list.
    await page.goto("/products");
    await expect(page.getByRole("heading", { name: "Products" })).toBeVisible();
    await expect(page.getByText("Heavyweight Cotton Tee")).toBeVisible();
    await captureDesktopAndMobile(page, "products-list", "/products");

    // Create a product -> redirects to edit screen.
    await page.goto("/products/new");
    await page.getByLabel("Title", { exact: true }).fill("Merino Wool Beanie");
    await page.getByLabel(/^Price for/).fill("0");
    // Vendor and Product type are search comboboxes since 0e382f6d: search, then pick the shop's value or add a new one.
    for (const [field, value] of [["Vendor", "Archway Studio"], ["Product type", "Accessories"]] as const) {
      await page.getByRole("combobox", { name: field }).click();
      await page.getByRole("searchbox", { name: "Search or type..." }).fill(value);
      await page.getByRole("option", { name: value, exact: true }).or(page.getByRole("button", { name: `Add “${value}”` })).click();
      await expect(page.getByRole("combobox", { name: field })).toHaveText(value);
    }
    await page.getByRole("button", { name: "Create active product", exact: true }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+/);
    await expect(page.getByRole("heading", { name: "Merino Wool Beanie" })).toBeVisible();
    await expect(page.getByTestId("save-bar").getByRole("button", { name: "Save" })).toBeDisabled();

    // Capture Products edit screenshots at 1440 and 390.
    const editUrl = page.url();
    await captureDesktopAndMobile(page, "products-edit", editUrl);

    // Update product & add variant.
    // Contextual save bar: appears on the first edit, Discard restores, leaving while dirty asks first.
    await page.getByLabel("Description", { exact: true }).fill("Soft 100% merino knit.");
    await expect(page.getByTestId("save-bar")).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(page.getByTestId("save-bar").getByRole("button", { name: "Save" })).toBeDisabled();
    // Description is a rich-text editor (contenteditable) since 0e382f6d, so it has text, not a value.
    await expect(page.getByLabel("Description", { exact: true })).toHaveText("");
    await page.getByLabel("Description", { exact: true }).fill("Soft 100% merino knit.");
    await page.getByRole("link", { name: "Products", exact: true }).first().click();
    const leave = page.getByRole("dialog", { name: "Leave without saving?" });
    await expect(leave).toBeVisible();
    await leave.getByRole("button", { name: "Stay" }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+/);
    await page.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Changes saved." })).toBeVisible();
    await expect(page.getByTestId("save-bar").getByRole("button", { name: "Save" })).toBeDisabled();

    // Each variant's fields are labelled by the variant ("SKU for Default Title"), and variants come from options, saved with the save bar (0e382f6d).
    await page.getByLabel("SKU for Default Title", { exact: true }).fill("BEANIE-OS-NVY");
    await page.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Changes saved." })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("SKU for Default Title", { exact: true })).toHaveValue("BEANIE-OS-NVY");
    // A click right after the reload, before hydration, is lost; click again until the option fields show (never once they are there).
    await expect(async () => {
      await page.getByRole("button", { name: "Add options like size or color" }).click();
      await expect(page.getByLabel("Option 1 name")).toBeVisible({ timeout: 2000 });
    }).toPass();
    await page.getByLabel("Option 1 name").fill("Size");
    for (const value of ["Small", "Large"]) {
      await page.getByLabel("Add value for Size").fill(value);
      await page.getByLabel("Add value for Size").press("Enter");
    }
    await page.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Changes saved." })).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("variants-editor").getByRole("button", { name: "Small", exact: true })).toBeVisible();
    await expect(page.getByTestId("variants-editor").getByRole("button", { name: "Large", exact: true })).toBeVisible();

    // Inventory: adjust stock on seeded variant.
    await page.goto(`/inventory?variantId=${fx.variantAId}`);
    await expect(page.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Inventory", exact: true })).toHaveAttribute("aria-current", "page");
    await page.getByLabel("In stock").fill("42");
    await page.getByRole("button", { name: "Set stock" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Inventory updated to 42 in stock" })).toBeVisible();
  });

  test("customers, discounts, content, and subscriptions: lists, details, and governed writes", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Customers list + detail + marketing consent write.
    await page.goto("/customers");
    await expect(page.getByRole("heading", { name: "Customers" })).toBeVisible();
    await captureDesktopAndMobile(page, "customers-list", "/customers");
    await page.getByRole("link", { name: /Maya Buyer|maya\.buyer@example\.com/i }).first().click();
    await expect(page).toHaveURL(/\/customers\//);
    await customerTool(page, "Marketing and tax");
    await page.getByRole("button", { name: "Update email consent", exact: true }).click();
    const emailDialog = page.getByRole("dialog", { name: "Update email consent" });
    await expect(emailDialog).toBeVisible();
    await expect(emailDialog.getByLabel("Email marketing")).toHaveValue("");
    await expect(emailDialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await emailDialog.getByLabel("Email marketing").selectOption("subscribed");
    await emailDialog.getByRole("button", { name: "Continue", exact: true }).click();
    const confirmDialog = page.getByRole("dialog", { name: "Subscribe to marketing emails" });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole("button", { name: "Subscribe", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "The customer is now subscribed to marketing emails." })).toBeVisible();

    // Discounts list + create + detail edit.
    await page.goto("/discounts");
    await expect(page.getByRole("heading", { name: "Discounts" })).toBeVisible();
    await expect(page.getByText("SAVE10")).toBeVisible();

    // Since 96a6a184 /discounts/new opens as "Amount off products", and the form refuses to save it without products.
    await page.goto("/discounts/new");
    await page.locator("#disc-code").fill("NOPRODUCTS");
    await page.getByLabel("Discount value").fill("15");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Choose the products this discount applies to.")).toBeVisible();
    await expect(page).toHaveURL(/\/discounts\/new$/);
    // A code discount for an amount off the order needs no products.
    await page.goto("/discounts/new?type=order");
    await page.locator("#disc-code").fill("SUMMER15");
    await page.getByLabel("Discount value").fill("15");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(page.getByRole("heading", { name: "SUMMER15" })).toBeVisible();

    await page.getByLabel("Discount value").fill("20");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Discount saved" })).toBeVisible();

    // Content: create a page and open its editor, then check the blog post list.
    await page.goto("/content/pages");
    await expect(page.getByText("About Archway")).toBeVisible();
    await page.getByRole("link", { name: "New page" }).first().click();
    await page.getByLabel("Title", { exact: true }).fill("Shipping Policy");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Shipping Policy" })).toBeVisible();

    await page.goto("/content/articles");
    await expect(page).toHaveURL(/\/content\/blog-posts$/);
    await expect(page.getByRole("heading", { name: "Content", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Content pages" }).getByRole("link", { name: "Blog posts" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("link", { name: "Spring lookbook", exact: true })).toBeVisible();

    await page.goto("/content/menus");
    await page.getByRole("button", { name: "Create menu" }).click();
    await page.getByLabel("Title").fill("Footer menu");
    await page.getByLabel("Web address").fill("footer-menu");
    await page.getByRole("dialog").getByRole("button", { name: "Create menu" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Menu created" })).toBeVisible();

    await page.goto("/content/redirects");
    await page.getByRole("button", { name: "New redirect" }).click();
    await page.getByLabel("From path").fill("/old-blog");
    await page.getByLabel("Target path or URL").fill("/pages/about-archway");
    await page.getByRole("button", { name: "Create redirect" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Redirect created" })).toBeVisible();

    // Subscriptions: contracts list + detail pause, selling plan group create.
    await page.goto("/subscriptions");
    await expect(page.getByRole("heading", { name: "Subscriptions" })).toBeVisible();
    await page.getByRole("link", { name: fx.pauseContractId }).click();
    await expect(page).toHaveURL(new RegExp(`/subscriptions/${fx.pauseContractId}$`));
    await page.getByRole("dialog").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Pause", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Subscription pause action completed" })).toBeVisible();

    await page.goto("/subscriptions?tab=plans");
    await page.getByRole("button", { name: "New selling plan group" }).click();
    await page.getByLabel("Group name").fill("Subscribe & Save");
    await page.getByRole("button", { name: "Save plan" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Selling plan group created" })).toBeVisible();
  });

  test("content editors create a blog post and preview the sections of a saved landing page", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/content/blog-posts");
    await page.getByRole("link", { name: "Manage blogs" }).click();
    await page.getByRole("link", { name: "New blog", exact: true }).first().click();
    await page.getByLabel("Title", { exact: true }).fill("Studio notes");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Studio notes" })).toBeVisible();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByRole("region", { name: "Saved content preview" })).toContainText("No published posts yet.");

    await page.goto("/content/blog-posts/new");
    await page.getByLabel("Title", { exact: true }).fill("Behind the scenes");
    await page.getByRole("combobox", { name: "Blog", exact: true }).click();
    await page.getByRole("option", { name: "Studio notes", exact: true }).click();
    await page.getByLabel("Tags", { exact: true }).fill("studio, journal");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Behind the scenes" })).toBeVisible();
    await expect(page.getByLabel("Tags", { exact: true })).toHaveValue("studio, journal");

    await page.goto("/content/landing-pages/new");
    await page.getByLabel("Title", { exact: true }).fill("Meet the makers");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Meet the makers" })).toBeVisible();
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Create section" }).click();
    await page.getByLabel("Section type").click();
      await page.getByRole("option", { name: "Newsletter signup", exact: true }).click();
    await page.getByLabel("Heading", { exact: true }).fill("News from the studio");
    await page.getByRole("button", { name: "Save section" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page.getByRole("button", { name: "Preview", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByRole("region", { name: "Saved content preview" })).toContainText("News from the studio");
    const question = await page.request.post("/api/admin/metaobjects", { data: {
      type: "faq_item", handle: `returns-${crypto.randomUUID()}`, fields: { question: "Where do I return the parcel?", answer: "At the shop." },
    } });
    expect(question.status()).toBe(201);
    const entry = await question.json();
    const faqSection = await page.request.post("/api/admin/metaobjects", { data: {
      type: "section_faq", handle: `faq-${entry.id}`, fields: { heading: "Parcel questions", items: JSON.stringify([`gid://shopify/Metaobject/${entry.legacyId}`]) },
    } });
    expect(faqSection.status()).toBe(201);
    const pickerReads: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.endsWith("/section-references")) pickerReads.push(request.url());
    });
    await page.reload();
    await expect(page.getByText("News from the studio", { exact: true })).toBeVisible();
    expect(pickerReads).toHaveLength(0);
    await page.getByRole("button", { name: "Add section", exact: true }).click();
    await page.getByRole("searchbox", { name: "Search Add section" }).fill("Parcel questions");
    await page.getByRole("button", { name: "Parcel questions", exact: true }).click();
    const faq = page.getByRole("listitem").filter({ has: page.getByText("Parcel questions", { exact: true }) });
    await faq.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByRole("dialog")).toContainText("Where do I return the parcel?");
    const priorReads = pickerReads.length;
    await page.getByRole("button", { name: "Choose questions" }).click();
    await page.getByRole("searchbox", { name: "Search Choose questions" }).fill("return");
    await expect(page.getByRole("button", { name: "Where do I return the parcel?", exact: true })).toBeDisabled();
    await expect.poll(() => pickerReads.length).toBeGreaterThan(priorReads);

  });

  test("editing a saved rich-text section preserves its heading, emphasis and link", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    const document = { type: "root", children: [
      { type: "heading", level: 2, children: [{ type: "text", value: "Studio" }] },
      { type: "paragraph", children: [
        { type: "text", value: "Visit ", bold: true },
        { type: "link", url: "https://example.test/visit", title: "Visit us", children: [{ type: "text", value: "our studio", italic: true }] },
      ] },
    ] };
    const section = await page.request.post("/api/admin/metaobjects", { data: {
      type: "section_rich_text", handle: `studio-${crypto.randomUUID()}`, fields: { heading: "Studio story", body: JSON.stringify(document) },
    } });
    expect(section.status()).toBe(201);
    const block = await section.json();
    const landing = await page.request.post("/api/admin/pages", { data: {
      title: "Formatted studio story", handle: `story-${block.id}`, templateSuffix: "landing",
    } });
    expect(landing.status()).toBe(201);
    const record = await landing.json();
    const attach = await page.request.put(`/api/admin/landing-pages/${record.id}/sections`, { data: {
      expectedVersion: record.version, sections: [`gid://shopify/Metaobject/${block.legacyId}`],
    } });
    expect(attach.status()).toBe(200);
    await page.goto(`/content/landing-pages/${record.id}`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const body = page.getByRole("textbox", { name: /^Body/ }).first();
    await body.focus();
    await body.press("Control+Home");
    await page.keyboard.insertText("A");
    await page.getByRole("button", { name: "Save section" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.reload();
    const saved = await page.request.get(`/api/admin/landing-pages/${record.id}`);
    expect(saved.status()).toBe(200);
    document.children[0]!.children[0]!.value = "AStudio";
    expect(JSON.parse((await saved.json()).sections[0].fields.body)).toEqual(document);
  });

  test("approvals four-eyes rule (self blocked, peer approves & rejects) + settings, reports, keys, gift cards, returns", async ({
    page,
  }) => {
    const fx = loadFixture();

    // 1. Sam Staff cannot approve their own request (four-eyes rule).
    await signIn(page, fx.keys.staff);
    await page.goto(`/approvals/${fx.staffApprovalId}`);
    await expect(page.getByText(/Four-eyes rule: you requested this action/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve & run" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Decline", exact: true })).toBeDisabled();

    // 2. Olive Owner views Approvals list (screenshots), approves Sam's request, and rejects Ops Bot's request.
    await signIn(page, fx.keys.owner);
    await page.goto("/approvals?status=pending");
    await expect(page.getByRole("heading", { name: "Approvals" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Create discount" })).toBeVisible();
    await captureDesktopAndMobile(page, "approvals", "/approvals?status=pending");

    await page.goto(`/approvals/${fx.staffApprovalId}`);
    await page.getByLabel(/Note \(optional\)/i).fill("Looks good for Q4 promo.");
    await page.getByRole("button", { name: "Approve & run" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Request approved and executed" })).toBeVisible();

    await page.goto(`/approvals/${fx.agentApprovalId}`);
    await page.getByLabel(/Note \(optional\)/i).fill("Keep manual tax mode for now.");
    await page.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Request rejected" })).toBeVisible();

    // 3. Settings: live tax, shipping zone create, brand save.
    await page.goto("/settings");
    const settingsMenu = page.getByRole("navigation", { name: "Settings", exact: true });
    await settingsMenu.getByRole("link", { name: "Shipping and locations" }).click();
    await page.getByRole("link", { name: /^General profile/ }).click();
    await page.getByRole("button", { name: "Create zone" }).click();
    const zoneDialog = page.getByRole("dialog", { name: "Create shipping zone" });
    await zoneDialog.getByLabel("Zone name").fill("North America");
    await zoneDialog.getByLabel("Countries").fill("US, CA");
    await zoneDialog.getByRole("button", { name: "Create zone" }).click();
    await expect(zoneDialog).toHaveCount(0);
    await expect(page.getByText("North America", { exact: true })).toBeVisible();

    await settingsMenu.getByRole("link", { name: "General", exact: true }).click();
    await page.getByRole("link", { name: /^Brand/ }).click();
    await page.getByRole("textbox", { name: "Slogan" }).fill("Built for modern commerce");
    await page.getByRole("button", { name: "Save brand", exact: true }).click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();

    // 4. Analytics, Reports, Keys, Gift cards, Returns.
    await page.goto("/analytics");
    await expect(page.getByRole("heading", { name: "Analytics" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Total sales over time", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Total sales breakdown", exact: true })).toBeVisible();

    await page.goto("/reports");
    await expect(page.getByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sales by product" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sales over time" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sales by discount" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Orders over time" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Inventory value" })).toBeVisible();

    await page.goto("/keys");
    await expect(page.getByRole("heading", { name: "People and access" })).toBeVisible();
    await page.getByRole("main").getByRole("link", { name: "People and access", exact: true }).click();
    await expect(page).toHaveURL(/\/users$/);
    await expect(page.locator("#admin-main").getByText("Olive Owner").first()).toBeVisible();

    await page.goto("/gift-cards");
    await expect(page.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Gift cards", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText(/Coming soon/i)).toHaveCount(0);
    await expect(page.getByText(/Seeded card|25\.00/).first()).toBeVisible();
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const download = page.waitForEvent("download");
    await page.getByRole("dialog").getByRole("button", { name: "Export gift cards" }).click();
    expect(new URL((await download).url()).pathname).toBe("/api/admin/gift-cards/export.csv");

    await page.goto("/returns");
    await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Returns", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText(/Coming soon/i)).toHaveCount(0);
    await expect(page.getByTestId("index-returns").getByText("Maya").or(page.getByTestId("index-returns").getByText(String(fx.plainOrder.number), { exact: true })).first()).toBeVisible();
  });

  test("settings > taxes and duties: toggle automatic tax, add and expire registration, update origin address", async ({
    page,
  }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // The settings menu and the section bookmark both open the taxes page.
    await page.goto("/settings");
    await page.getByRole("link", { name: "Taxes", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/taxes$/);
    await expect(page.getByRole("heading", { name: "Tax regions", exact: true })).toBeVisible();
    await page.goto("/settings?section=taxes");
    await expect(page.getByRole("heading", { name: "Tax regions", exact: true })).toBeVisible();

    // Seeded regions appear as Collecting; global tax settings note and customer exemptions link are visible.
    for (const region of [
      "California, US",
      "New York, US",
      "Texas, US",
      "Canada",
    ]) {
      const row = page.getByRole("row", { name: region });
      await expect(row).toBeVisible();
      await expect(row.getByText("Collecting", { exact: true })).toBeVisible();
    }

    await expect(page.getByRole("link", { name: "Tax on prices This is set for each market. Markets" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Tax on prices This is set for each market. Markets" })).toHaveAttribute("href", "/markets");
    await openDisclosure(page.getByRole("main"), "More");
    const exemptionsLink = page.getByRole("link", { name: /Manage customer tax exemptions/i });
    await expect(exemptionsLink).toBeVisible();
    await expect(exemptionsLink).toHaveAttribute("href", "/customers");

    // No internal Stripe IDs (taxreg_) or governed action codes (cm.) appear anywhere on the page.
    const mainText = (await page.locator("#admin-main").textContent()) ?? "";
    expect(mainText).not.toContain("taxreg_");
    expect(mainText).not.toMatch(/\bcm\.[a-z_]+/);

    const tax = await taxService(page);
    await expect(tax.none).toBeChecked();
    await tax.save(true);
    await expect(page.getByRole("status").filter({ hasText: "Automatic tax calculation turned on" })).toBeVisible();
    const enabled = await taxService(page);
    await expect(enabled.stripe).toBeChecked();
    await enabled.cancel();
    await page.reload({ waitUntil: "networkidle" });
    const persisted = await taxService(page);
    await expect(persisted.stripe).toBeChecked();
    await persisted.cancel();

    // Capture desktop (1440) and mobile (390) proof screenshots.
    await captureDesktopAndMobile(page, "settings-taxes", "/settings/taxes");

    // Add a new US registration (Washington) and verify it appears as Collecting.
    await page.getByRole("button", { name: "Add region" }).click();
    const addDialog = page.getByRole("dialog", { name: "Add tax registration" });
    await expect(addDialog).toBeVisible();
    await addDialog.locator("#add-reg-country").click();
    await page.getByRole("option", { name: "United States", exact: true }).click();
    await addDialog.locator("#add-reg-state").click();
    await page.getByRole("option", { name: "Washington", exact: true }).click();
    await addDialog.getByRole("button", { name: "Collect tax" }).click();
    await expect(addDialog).toBeHidden();

    const waRow = page.getByRole("row", { name: "Washington, US" });
    await expect(waRow).toBeVisible();
    await expect(waRow.getByText("Collecting", { exact: true })).toBeVisible();

    // Stop collecting in Washington via confirmation dialog and verify it moves to Not collecting / Expired.
    await waRow.getByRole("button", { name: "Details for Washington, US" }).click();
    await page.getByRole("button", { name: "Stop collecting" }).click();
    const confirmDialog = page.getByRole("dialog", {
      name: /Stop collecting tax in United States, Washington\?/i,
    });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole("button", { name: "Confirm" }).click();
    await expect(confirmDialog).toBeHidden();

    await page.getByRole("button", { name: "Filter tax regions" }).click();
    await page.getByRole("tab", { name: /Expired/i }).click();
    const expiredWaRow = page.getByRole("row", { name: "Washington, US" });
    await expect(expiredWaRow).toBeVisible();
    await expect(expiredWaRow.getByText("Not collecting", { exact: true })).toBeVisible();

    // Update the business origin address using the contextual Save bar and verify it persists.
    const origin = page.getByRole("button", { name: /^Origin address/ });
    if (await origin.getAttribute("aria-expanded") === "false") await origin.click();
    const streetInput = page.getByLabel("Street address");
    const postalInput = page.getByLabel("Postal / ZIP code");
    await streetInput.fill("100 Pine St");
    await postalInput.fill("94111");

    const saveBar = page.getByRole("region", { name: "Unsaved changes" });
    await expect(saveBar).toBeVisible();
    await saveBar.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Business origin address saved" })).toBeVisible();
    await expect(saveBar).toBeHidden();

    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByLabel("Street address")).toHaveValue("100 Pine St");
    await expect(page.getByLabel("Postal / ZIP code")).toHaveValue("94111");

    // Turn automatic tax back off. The shop is shared by every spec in the run: with Stripe Tax on, checkouts made later
    // (refundui1's /gift-card-order hook) wait for a tax calculation that the fake Stripe never gives, expire, and make no order.
    await (await taxService(page)).save(false);
    await page.reload({ waitUntil: "networkidle" });
    const restored = await taxService(page);
    await expect(restored.none).toBeChecked();
    await restored.cancel();
  });
});
