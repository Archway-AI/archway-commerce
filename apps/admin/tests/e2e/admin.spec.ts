import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { openSettings, SHOTS_DIR } from "./helpers.ts";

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
  await page.getByLabel("Staff key").fill(key);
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
    await page.getByLabel("Staff key").fill("cmk_invalid_key_000");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Invalid, expired, or revoked staff key" }),
    ).toBeVisible();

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

    // Owners can manage access and review approvals from Settings.
    await openSettings(page);
    await expect(page.getByRole("link", { name: "Users and permissions" }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: /^Approvals/ }).first()).toBeVisible();

    // Capture Home screenshots at 1440 and 390.
    await captureDesktopAndMobile(page, "home", "/");

    // Sign out through the account menu.
    await page.getByRole("button", { name: /Olive Owner/i }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in\?signed_out=1$/);

    // Staff sign-in hides owner-only nav entry and guards /keys.
    await signIn(page, fx.keys.staff);
    await page.goto("/settings");
    await expect(page.getByRole("link", { name: "Users and permissions" })).toHaveCount(0);
    await page.goto("/keys");
    await expect(page.getByRole("main").getByRole("alert").filter({ hasText: "Owner access required" })).toBeVisible();
  });

  test("index table: nav sub-items, search and filter chips, saved view per staff, column picker, bulk action", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Orders and Content show their sub-pages as tabs under the page title.
    const ordersPages = page.getByRole("navigation", { name: "Orders pages" });
    await page.goto("/orders");
    await expect(ordersPages.getByRole("link", { name: "Drafts" })).toBeVisible();
    await expect(ordersPages.getByRole("link", { name: "Abandoned checkouts" })).toBeVisible();
    await page.goto("/content/menus");
    for (const name of ["Pages", "Blog posts", "Menus", "Redirects"]) {
      await expect(page.getByRole("navigation", { name: "Content pages" }).getByRole("link", { name, exact: true })).toBeVisible();
    }

    // Two throwaway discounts to act on (cm.discount.create through the BFF, like the form).
    const origin = new URL(page.url()).origin;
    for (const code of ["BULKA10", "BULKB10"]) {
      const res = await page.request.post("/api/admin/discounts", {
        headers: { origin },
        data: { active: true, title: code, method: "code", kind: "percentage", code, percentOff: 10 },
      });
      expect(res.ok()).toBe(true);
    }

    await page.goto("/discounts");
    const table = page.getByRole("main").getByTestId("index-discounts");
    await expect(table.getByText("BULKA10")).toBeVisible();

    // Search narrows the list; a filter chip appears for a select filter.
    await table.getByRole("searchbox", { name: "Search" }).fill("BULK");
    await table.getByRole("searchbox", { name: "Search" }).press("Enter");
    await expect(page).toHaveURL(/q=BULK/);
    await expect(table.getByText("SAVE10")).toHaveCount(0);
    await table.getByLabel("Add filter").click();
    await page.getByRole("menu").getByRole("menuitem", { name: "Method" }).click();
    await table.getByRole("combobox", { name: "Method" }).selectOption({ label: "Code" });
    await table.getByRole("button", { name: "Apply" }).click();
    await expect(page).toHaveURL(/method=code/);
    await expect(table.getByRole("button", { name: "Remove filter Method" })).toBeVisible();

    // Save the filters as a view; it becomes a tab and survives a reload.
    await table.getByRole("button", { name: "Save as view" }).click();
    await table.getByLabel("View name").fill("Bulk codes");
    await table.getByRole("button", { name: "Save", exact: true }).click();
    await expect(table.getByRole("tab", { name: "Bulk codes" })).toHaveAttribute("aria-selected", "true");
    await page.goto("/discounts");
    await table.getByRole("tab", { name: "Bulk codes" }).click();
    await expect(page).toHaveURL(/q=BULK/);
    await expect(table.getByText("BULKB10")).toBeVisible();

    // A second staff member does not see the first one's view.
    await signIn(page, fx.keys.staff);
    await page.goto("/discounts");
    await expect(page.getByRole("main").getByTestId("index-discounts").getByRole("tab", { name: "Bulk codes" })).toHaveCount(0);
    await signIn(page, fx.keys.owner);

    // Column picker hides a column.
    await page.goto("/discounts?q=BULK");
    await expect(table.getByRole("columnheader", { name: "Method" })).toBeVisible();
    // The column picker is a menu (in a portal) of checkboxes, each named by its column.
    await table.getByLabel("Choose columns").click();
    await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "Method", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(table.getByRole("columnheader", { name: "Method" })).toHaveCount(0);

    // Select all on the page, then run the bulk delete (governed cm.discount.delete).
    await table.getByRole("checkbox", { name: "Select all on page" }).check();
    await expect(table.getByRole("toolbar", { name: "Bulk actions" })).toContainText("selected");
    // Delete discounts lives under More bulk actions and asks in the kit's confirm dialog, not window.confirm().
    await table.getByRole("button", { name: "More bulk actions" }).click();
    await page.getByRole("menu").getByRole("menuitem", { name: "Delete discounts" }).click();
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
    const picker = page.getByRole("combobox", { name: "Date range" });
    await expect(picker).toHaveText("Last 7 days");
    await picker.click();
    await page.getByRole("option", { name: "Last 30 days" }).click();
    await expect(page).toHaveURL(/range=30d/);
    await expect(picker).toHaveText("Last 30 days");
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
    await expect(page.getByRole("link", { name: `#${fx.plainOrder.number}` })).toBeVisible();
    await expect(page.getByRole("link", { name: `#${fx.subOrder.number}` })).toBeVisible();
    await captureDesktopAndMobile(page, "orders-list", "/orders");

    // Plain order detail: no subscription checkbox, refund works end-to-end.
    const main = page.getByRole("main");
    await page.goto(`/orders/${fx.plainOrder.number}`);
    await expect(page.getByRole("heading", { name: `#${fx.plainOrder.number}` })).toBeVisible();
    // The order header includes Refund and More actions.
    await expect(main.getByTestId("page-actions").getByText("Refund", { exact: true })).toBeVisible();
    await main.getByTestId("page-actions").getByRole("button", { name: "More actions" }).click();
    await expect(page.locator('[data-archway-action="cm.order.cancel"]').first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(main.getByLabel(/Also cancel the subscription/i)).toHaveCount(0);

    // Follow Refund, select items or enter an amount, then confirm.
    // The test engine gives the plain order an open dispute (scripts/e2e-engine.mjs). Since 236b0f46 the engine refuses a refund on a disputed payment,
    // so the refund is refused, nothing is refunded, and the page stays on the refund with the engine's reason.
    await main.getByTestId("page-actions").getByText("Refund", { exact: true }).click();
    await expect(page).toHaveURL(/\/orders\/[^/]+\/refund$/);
    await main.getByLabel("Refund amount").fill("10.00");
    await main.getByLabel("Reason for refund").fill("partial_customer_request");
    await main.getByRole("button", { name: "Refund $10.00" }).click();
    await page.getByRole("dialog", { name: "Confirm refund" }).getByRole("button", { name: "Refund $10.00" }).click();
    await expect(main.getByText("No Stripe charge is available for the remaining refund.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/orders/${fx.plainOrder.id}/refund$`));

    // An order with no dispute still refunds end to end, and lands back on the order.
    await page.goto(`/orders/${fx.subOrder.id}/refund`);
    await main.getByLabel("Refund amount").fill("10.00");
    await main.getByLabel("Reason for refund").fill("partial_customer_request");
    await main.getByRole("button", { name: "Refund $10.00" }).click();
    await page.getByRole("dialog", { name: "Confirm refund" }).getByRole("button", { name: "Refund $10.00" }).click();
    await expect(page).toHaveURL(new RegExp(`/orders/${fx.subOrder.id}$`));
    await expect(main.getByText("Refund succeeded").or(main.getByText("Refund pending")).first()).toBeVisible();

    // Subscription-linked order detail: checkbox shows and sends cancelSubscription: true.
    await page.goto(`/orders/${fx.subOrder.number}`);
    await expect(page.getByRole("heading", { name: `#${fx.subOrder.number}` })).toBeVisible();
    await main.getByTestId("page-actions").getByRole("button", { name: "More actions" }).click();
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
    const cancelResponse = page.waitForResponse(
      (res) => res.url().endsWith(`/api/admin/orders/${fx.subOrder.id}/cancel`) && res.request().method() === "POST",
    );
    await page.getByRole("dialog", { name: "Cancel order" }).getByRole("button", { name: "Cancel order" }).click();
    expect((await cancelResponse).status()).toBe(200);
    await expect(page.getByRole("dialog", { name: "Cancel order" })).toHaveCount(0);
    await expect(page.getByRole("main").getByRole("heading", { name: "Cancelled" }).first()).toBeVisible();
    // The engine requires restock and by (the staff name).
    expect(capturedCancelPayload).toEqual({ reason: "customer", restock: true, by: "Olive Owner", cancelSubscription: true });
  });

  test("products & inventory: list, create product, edit product + variant, and adjust stock", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Products list.
    const main = page.getByRole("main");
    await page.goto("/products");
    await expect(page.getByRole("heading", { name: "Products" })).toBeVisible();
    await expect(main.getByText("Heavyweight Cotton Tee")).toBeVisible();
    await captureDesktopAndMobile(page, "products-list", "/products");

    // Create a product -> redirects to edit screen.
    await page.goto("/products/new");
    await main.getByLabel("Title", { exact: true }).fill("Merino Wool Beanie");
    // Vendor and Product type are search comboboxes since 0e382f6d: search, then pick the shop's value or add a new one.
    for (const [field, value] of [["Vendor", "Archway Studio"], ["Product type", "Accessories"]] as const) {
      await main.getByRole("combobox", { name: field }).click();
      await page.getByRole("searchbox", { name: "Search or type..." }).fill(value);
      await page.getByRole("option", { name: value, exact: true }).or(page.getByRole("button", { name: `Add “${value}”` })).click();
      await expect(main.getByRole("combobox", { name: field })).toHaveText(value);
    }
    await main.getByRole("button", { name: "Create product" }).click();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+/);
    await expect(page.getByRole("heading", { name: "Merino Wool Beanie" })).toBeVisible();
    await expect(main.getByRole("region", { name: "Unsaved changes" })).toHaveCount(0);
    await expect(main.getByTestId("save-bar").getByRole("button", { name: "Save" })).toBeDisabled();

    // Capture Products edit screenshots at 1440 and 390.
    const editUrl = page.url();
    await captureDesktopAndMobile(page, "products-edit", editUrl);

    // Update product & add variant.
    // Contextual save bar: appears on the first edit, Discard restores, leaving while dirty asks first.
    await main.getByLabel("Description", { exact: true }).fill("Soft 100% merino knit.");
    await expect(main.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
    await main.getByRole("button", { name: "Discard" }).click();
    await expect(main.getByRole("region", { name: "Unsaved changes" })).toHaveCount(0);
    // Description is a rich-text editor (contenteditable) since 0e382f6d, so it has text, not a value.
    await expect(main.getByLabel("Description", { exact: true })).toHaveText("");
    await main.getByLabel("Description", { exact: true }).fill("Soft 100% merino knit.");
    const productsLink = page.getByRole("link", { name: "Products", exact: true }).first();
    await productsLink.click();
    const leaveDialog = page.getByRole("dialog", { name: "Leave this page?" });
    await expect(leaveDialog).toContainText("Changes you made are not saved.");
    await leaveDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(productsLink).toBeFocused();
    await expect(page).toHaveURL(/\/products\/[0-9a-f-]+/);
    await main.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Saved product changes" })).toBeVisible();
    await expect(main.getByRole("region", { name: "Unsaved changes" })).toHaveCount(0);

    // Each variant's fields are labelled by the variant ("SKU for Default Title"), and variants come from options, saved with the save bar (0e382f6d).
    await main.getByLabel("SKU for Default Title", { exact: true }).fill("BEANIE-OS-NVY");
    await main.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Saved product changes" })).toBeVisible();
    await page.reload();
    await expect(main.getByLabel("SKU for Default Title", { exact: true })).toHaveValue("BEANIE-OS-NVY");
    // A click right after the reload, before hydration, is lost; click again until the option fields show (never once they are there).
    await expect(async () => {
      await main.getByRole("button", { name: "Add options like size or color" }).click();
      await expect(main.getByLabel("Option 1 name")).toBeVisible({ timeout: 2000 });
    }).toPass();
    await main.getByLabel("Option 1 name").fill("Size");
    for (const value of ["Small", "Large"]) {
      await main.getByLabel("Add value for Size").fill(value);
      await main.getByLabel("Add value for Size").press("Enter");
    }
    await main.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Saved product changes" })).toBeVisible();
    await page.reload();
    await expect(main.getByTestId("variants-editor").getByText("Small", { exact: true }).first()).toBeVisible();
    await expect(main.getByTestId("variants-editor").getByText("Large", { exact: true }).first()).toBeVisible();

    // Inventory: adjust stock on seeded variant, then restore 25 so later specs observe the seeded baseline.
    await page.goto(`/inventory?variantId=${fx.variantAId}`);
    await expect(page.getByRole("heading", { name: "Products", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Products pages" }).getByRole("link", { name: "Inventory", exact: true })).toHaveAttribute("aria-current", "page");
    await main.getByLabel("On-hand quantity").fill("42");
    await main.getByRole("button", { name: "Set on-hand stock" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Inventory updated to 42 on hand" })).toBeVisible();
    await main.getByLabel("On-hand quantity").fill("25");
    await main.getByRole("button", { name: "Set on-hand stock" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Inventory updated to 25 on hand" })).toBeVisible();
  });

  test("customers, discounts, content, and subscriptions: lists, details, and governed writes", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Customers list + detail + marketing consent write.
    // Use a dedicated throwaway customer for the marketing consent mutation so seeded Maya Buyer stays
    // in her initial "Not subscribed" state for later specs in the shared-shop main E2E family (e.g. custui1).
    await page.goto("/customers");
    await expect(page.getByRole("heading", { name: "Customers" })).toBeVisible();
    await expect(page.getByRole("link", { name: /Maya Buyer|maya\.buyer@example\.com/i }).first()).toBeVisible();
    await captureDesktopAndMobile(page, "customers-list", "/customers");
    await page.goto("/customers/new");
    const consentEmail = `admin-consent-${Date.now()}@example.com`;
    await page.getByLabel("First name").first().fill("Consent");
    await page.getByLabel("Last name").first().fill("Tester");
    await page.getByLabel("Email", { exact: true }).fill(consentEmail);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page).toHaveURL(/\/customers\/[0-9a-f-]{36}$/, { timeout: 20_000 });
    await expect(page.getByRole("heading", { name: "Consent Tester" })).toBeVisible();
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
    const main = page.getByRole("main");
    await page.goto("/discounts");
    await expect(page.getByRole("heading", { name: "Discounts" })).toBeVisible();
    await expect(main.getByText("SAVE10")).toBeVisible();

    // Since 96a6a184 /discounts/new opens as "Amount off products", and the form refuses to save it without products.
    await page.goto("/discounts/new");
    await main.locator("#disc-code").fill("NOPRODUCTS");
    await main.getByLabel("Discount value").fill("15");
    await main.getByRole("button", { name: "Save discount" }).click();
    await expect(main.getByText("Choose the products this discount applies to.")).toBeVisible();
    await expect(page).toHaveURL(/\/discounts\/new$/);
    // A code discount for an amount off the order needs no products.
    await page.goto("/discounts/new?type=order");
    await main.locator("#disc-code").fill("SUMMER15");
    await main.getByLabel("Discount value").fill("15");
    await main.getByRole("button", { name: "Save discount" }).click();
    await expect(page).toHaveURL(/\/discounts\/[0-9a-f-]+$/);
    await expect(page.getByRole("heading", { name: "SUMMER15" })).toBeVisible();

    await main.getByLabel("Discount value").fill("20");
    await main.getByRole("button", { name: "Save changes" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Discount saved" })).toBeVisible();

    // Content: create a page and open its editor, then check the blog post list.
    await page.goto("/content/pages");
    await expect(main.getByText("About Archway")).toBeVisible();
    await main.getByRole("link", { name: "Add page" }).first().click();
    await main.getByLabel("Title", { exact: true }).fill("Shipping Policy");
    await main.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Shipping Policy" })).toBeVisible();

    await page.goto("/content/articles");
    await expect(page).toHaveURL(/\/content\/blog-posts$/);
    await expect(page.getByRole("heading", { name: "Content", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Content pages" }).getByRole("link", { name: "Blog posts", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(main.getByRole("link", { name: "Spring lookbook" })).toBeVisible();

    await page.goto("/content/menus");
    await main.getByLabel("Menu title").fill("Footer menu");
    await main.getByLabel("Handle").fill("footer-menu");
    await main.getByRole("button", { name: "Create menu" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Menu created" })).toBeVisible();

    await page.goto("/content/redirects");
    await main.getByLabel("From path").fill("/old-blog");
    await main.getByLabel("Target path or URL").fill("/pages/about-archway");
    await main.getByRole("button", { name: "Create redirect" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Redirect created" })).toBeVisible();

    // Subscriptions: contracts list + detail pause, selling plan group create.
    await page.goto("/subscriptions");
    await expect(page.getByRole("heading", { name: "Subscriptions" })).toBeVisible();
    await main.getByRole("link", { name: fx.contractId }).click();
    await expect(page).toHaveURL(new RegExp(`/subscriptions/${fx.contractId}$`));
    await main.getByRole("button", { name: "Pause" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Subscription pause action completed" })).toBeVisible();

    await page.goto("/subscriptions?tab=plans");
    await main.getByLabel("Group name").fill("Subscribe & Save");
    await main.getByRole("button", { name: "Create selling plan group" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Selling plan group created" })).toBeVisible();
  });

  test("content editors create a blog post and preview the sections of a saved landing page", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/content/blog-posts");
    await page.getByRole("link", { name: "Manage blogs" }).click();
    await page.getByRole("link", { name: "Add blog", exact: true }).first().click();
    await page.getByLabel("Title", { exact: true }).fill("Studio notes");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Studio notes" })).toBeVisible();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByRole("region", { name: "Saved content preview" })).toContainText("No published posts yet.");

    await page.goto("/content/blog-posts/new");
    await page.getByLabel("Title", { exact: true }).fill("Behind the scenes");
    await page.getByRole("combobox", { name: "Blog", exact: true }).selectOption({ label: "Studio notes" });
    await page.getByLabel("Tags", { exact: true }).fill("studio, journal");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Behind the scenes" })).toBeVisible();
    await expect(page.getByLabel("Tags", { exact: true })).toHaveValue("studio, journal");

    await page.goto("/content/landing-pages/new");
    await page.getByLabel("Title", { exact: true }).fill("Meet the makers");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Meet the makers" })).toBeVisible();
    await page.getByRole("button", { name: "Create section" }).click();
    await page.getByLabel("Section type").selectOption("section_newsletter_signup");
    await page.getByLabel("Heading", { exact: true }).fill("News from the studio");
    await page.getByRole("button", { name: "Save section" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Preview", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(page.getByRole("region", { name: "Saved content preview" })).toContainText("News from the studio");
    const origin = new URL(page.url()).origin;
    const question = await page.request.post("/api/admin/metaobjects", { headers: { origin }, data: {
      type: "faq_item", handle: `returns-${crypto.randomUUID()}`, fields: { question: "Where do I return the parcel?", answer: "At the shop." },
    } });
    expect(question.status()).toBe(201);
    const entry = await question.json();
    const faqSection = await page.request.post("/api/admin/metaobjects", { headers: { origin }, data: {
      type: "section_faq", handle: `faq-${entry.id}`, fields: { heading: "Parcel questions", items: JSON.stringify([`gid://shopify/Metaobject/${entry.legacyId}`]) },
    } });
    expect(faqSection.status()).toBe(201);
    const pickerReads: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.endsWith("/section-references")) pickerReads.push(request.url());
    });
    await page.reload();
    await expect(page.getByRole("main").getByText("News from the studio", { exact: true })).toBeVisible();
    expect(pickerReads).toHaveLength(0);
    await page.getByRole("main").getByRole("button", { name: "Add section", exact: true }).click();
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
    const origin = new URL(page.url()).origin;
    const section = await page.request.post("/api/admin/metaobjects", { headers: { origin }, data: {
      type: "section_rich_text", handle: `studio-${crypto.randomUUID()}`, fields: { heading: "Studio story", body: JSON.stringify(document) },
    } });
    expect(section.status()).toBe(201);
    const block = await section.json();
    const landing = await page.request.post("/api/admin/pages", { headers: { origin }, data: {
      title: "Formatted studio story", handle: `story-${block.id}`, templateSuffix: "landing",
    } });
    expect(landing.status()).toBe(201);
    const record = await landing.json();
    const attach = await page.request.put(`/api/admin/landing-pages/${record.id}/sections`, { headers: { origin }, data: {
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
    await expect(page.getByRole("button", { name: "Reject" })).toBeDisabled();

    // 2. Olive Owner views Approvals list (screenshots), approves Sam's request, and rejects Ops Bot's request.
    await signIn(page, fx.keys.owner);
    await page.goto("/approvals?status=pending");
    await expect(page.getByRole("heading", { name: "Approvals" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Create discount" })).toBeVisible();
    await captureDesktopAndMobile(page, "approvals", "/approvals?status=pending");

    await page.goto(`/approvals/${fx.staffApprovalId}`);
    await page.getByLabel(/Decision note/i).fill("Looks good for Q4 promo.");
    await page.getByRole("button", { name: "Approve & run" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Request approved and executed" })).toBeVisible();

    await page.goto(`/approvals/${fx.agentApprovalId}`);
    await page.getByLabel(/Decision note/i).fill("Keep manual tax mode for now.");
    await page.getByRole("button", { name: "Reject" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Request rejected" })).toBeVisible();

    // 3. Settings: live tax, shipping zone create, brand save.
    await page.goto("/settings");
    const settingsMenu = page.getByRole("navigation", { name: "Settings", exact: true });
    await settingsMenu.getByRole("link", { name: "Shipping and delivery" }).click();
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
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();

    // 4. Analytics, Reports, Keys, Users, Gift cards, Returns.
    await page.goto("/analytics");
    await expect(page.getByRole("heading", { name: "Analytics" })).toBeVisible();
    await expect(page.getByRole("main").getByText("Total sales over time")).toBeVisible();
    await expect(page.getByRole("main").getByText("Total sales breakdown")).toBeVisible();

    await page.goto("/reports");
    await expect(page.getByRole("heading", { name: "Reports", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: "Sales by product" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: "Sales over time" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: "Sales by discount" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: "Orders over time" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("link", { name: "Inventory value" })).toBeVisible();

    await page.goto("/keys");
    await expect(page.getByRole("heading", { name: "API and agent keys", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("main").getByTestId("keys-table")).toContainText("Ops Bot");

    await page.goto("/users");
    await expect(page.getByRole("heading", { name: "Users and permissions", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("main").getByTestId("staff-table")).toContainText("Olive Owner");

    await page.goto("/gift-cards");
    await expect(page.getByRole("heading", { name: "Products", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Products pages" }).getByRole("link", { name: "Gift cards", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText(/Coming soon/i)).toHaveCount(0);
    await expect(page.getByText(/Seeded card|25\.00/).first()).toBeVisible();
    await page.getByRole("main").getByRole("button", { name: "Export", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Export gift cards" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Export gift cards" })).toHaveCount(0);
    const gcExport = await page.request.get("/api/admin/gift-cards/export.csv");
    expect(gcExport.status()).toBe(200);
    expect(gcExport.headers()["content-type"]).toContain("text/csv");

    await page.goto("/returns");
    await expect(page.getByRole("heading", { name: "Orders", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Orders pages" }).getByRole("link", { name: "Returns", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("main").getByText(/Coming soon/i)).toHaveCount(0);
    const returnsTable = page.getByRole("main").getByTestId("index-returns");
    await expect(returnsTable.getByText("Maya").or(returnsTable.getByText(`#${fx.plainOrder.number}`)).first()).toBeVisible();
  });

  test("settings > taxes and duties: toggle automatic tax, add and expire registration, update origin address", async ({
    page,
  }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Settings menu "Taxes and duties" navigates directly to /settings/taxes.
    await page.goto("/settings");
    await page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Taxes and duties", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/taxes$/);
    await expect(page.getByRole("heading", { name: "Taxes and duties", exact: true, level: 1 })).toBeVisible();

    // Seeded regions appear as Collecting; global tax settings note and customer exemptions link are visible.
    const main = page.getByRole("main");
    const taxRegions = main.getByRole("region", { name: "Tax regions" });
    for (const region of [
      "United States, California",
      "United States, New York",
      "United States, Texas",
      "Canada",
    ]) {
      const row = taxRegions.locator("tbody tr", { hasText: region });
      await expect(row).toBeVisible();
      await expect(row.getByText("Collecting", { exact: true })).toBeVisible();
    }

    await expect(main.getByText("Configured per market", { exact: true })).toBeVisible();
    await expect(main.getByRole("link", { name: /Manage markets/i })).toHaveAttribute("href", "/markets");
    const exemptionsLink = main.getByRole("link", { name: /Manage customer tax exemptions/i });
    await expect(exemptionsLink).toBeVisible();
    await expect(exemptionsLink).toHaveAttribute("href", "/customers");

    // No internal Stripe IDs (taxreg_) or governed action codes (cm.) appear anywhere on the page.
    const mainText = (await main.textContent()) ?? "";
    expect(mainText).not.toContain("taxreg_");
    expect(mainText).not.toMatch(/\bcm\.[a-z_]+/);

    // Toggle "Calculate tax automatically" on and verify it persists across reload.
    const taxSwitch = main.getByRole("switch", { name: /Calculate tax automatically/i });
    await expect(taxSwitch).toHaveAttribute("aria-checked", "false");
    await taxSwitch.click();
    await expect(taxSwitch).toHaveAttribute("aria-checked", "true");
    await expect(main.getByRole("status").filter({ hasText: "Automatic tax calculation turned on" })).toBeVisible();

    await page.reload({ waitUntil: "networkidle" });
    await expect(main.getByRole("switch", { name: /Calculate tax automatically/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Capture desktop (1440) and mobile (390) proof screenshots.
    await captureDesktopAndMobile(page, "settings-taxes", "/settings/taxes");

    // Add a new US registration (Washington) and verify it appears as Collecting.
    await main.getByRole("button", { name: "Add registration" }).click();
    const addDialog = page.getByRole("dialog", { name: "Add tax registration" });
    await expect(addDialog).toBeVisible();
    await addDialog.getByLabel("Country or region").selectOption("US");
    await addDialog.getByLabel("State").selectOption("WA");
    await addDialog.getByRole("button", { name: "Collect tax" }).click();
    await expect(addDialog).toBeHidden();

    const waRow = taxRegions.locator("tbody tr", { hasText: "United States, Washington" });
    await expect(waRow).toBeVisible();
    await expect(waRow.getByText("Collecting", { exact: true })).toBeVisible();

    // Stop collecting in Washington via confirmation dialog and verify it moves to Not collecting / Expired.
    await waRow.getByRole("button", { name: "Stop collecting" }).click();
    const confirmDialog = page.getByRole("dialog", {
      name: /Stop collecting tax in United States, Washington\?/i,
    });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole("button", { name: "Confirm" }).click();
    await expect(confirmDialog).toBeHidden();

    await taxRegions.getByRole("tab", { name: /Expired/i }).click();
    const expiredWaRow = taxRegions.locator("tbody tr", { hasText: "United States, Washington" });
    await expect(expiredWaRow).toBeVisible();
    await expect(expiredWaRow.getByText("Not collecting", { exact: true })).toBeVisible();

    // Update the business origin address using the contextual Save bar and verify it persists.
    const streetInput = main.getByLabel("Street address");
    const postalInput = main.getByLabel("Postal / ZIP code");
    await streetInput.fill("100 Pine St");
    await postalInput.fill("94111");

    const saveBar = main.getByRole("region", { name: "Unsaved changes" });
    await expect(saveBar).toBeVisible();
    await saveBar.getByRole("button", { name: "Save" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Business origin address saved" })).toBeVisible();
    await expect(saveBar).toBeHidden();

    await page.reload({ waitUntil: "networkidle" });
    await expect(main.getByLabel("Street address")).toHaveValue("100 Pine St");
    await expect(main.getByLabel("Postal / ZIP code")).toHaveValue("94111");

    // Turn automatic tax back off. The shop is shared by every spec in the run: with Stripe Tax on, checkouts made later
    // (refundui1's /gift-card-order hook) wait for a tax calculation that the fake Stripe never gives, expire, and make no order.
    const taxSwitchAgain = main.getByRole("switch", { name: /Calculate tax automatically/i });
    await taxSwitchAgain.click();
    await expect(taxSwitchAgain).toHaveAttribute("aria-checked", "false");
    await page.reload({ waitUntil: "networkidle" });
    await expect(main.getByRole("switch", { name: /Calculate tax automatically/i })).toHaveAttribute("aria-checked", "false");
  });
});
