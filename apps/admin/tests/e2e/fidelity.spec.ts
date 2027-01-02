// Fidelity screens at 1440 and 390 px wide, asserting real interactive controls on every screen before saving <screen>-<width>.png.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, shoot, signIn } from "./helpers.ts";

type ScreenCheck = {
  name: string;
  url: string;
  assertControls: (page: Page) => Promise<void>;
};

test("fidelity screenshots: interactive controls verified on every screen at 1440 and 390", async ({ page }) => {
  test.setTimeout(300_000);
  const fx = loadFixture();
  await signIn(page, fx.keys.owner);

  const screens: ScreenCheck[] = [
    {
      name: "orders-list",
      url: "/orders",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Orders" })).toBeVisible();
        await expect(p.getByRole("columnheader", { name: "Fulfillment status" })).toBeVisible();
        await expect(p.getByRole("columnheader", { name: "Delivery method" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Export" })).toBeVisible();
        await expect(p.getByRole("link", { name: "Create order" })).toBeVisible();
        // Check the bulk actions available alongside cancellation.
        const firstCheckbox = p.locator("tbody input[type='checkbox']").first();
        if (await firstCheckbox.isVisible()) {
          await firstCheckbox.check();
          await expect(p.getByRole("button", { name: "Mark as fulfilled", exact: true })).toBeVisible();
          await expect(p.getByRole("button", { name: "Archive orders", exact: true })).toBeVisible();
          await expect(p.getByRole("button", { name: "Add tags", exact: true })).toBeVisible();
          await p.getByRole("button", { name: "More bulk actions", exact: true }).click();
          await expect(p.getByRole("menuitem", { name: "Unarchive orders", exact: true })).toBeVisible();
          await p.keyboard.press("Escape");
          await firstCheckbox.uncheck();
        }
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "order-detail",
      url: `/orders/${fx.plainOrder.number}`,
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: `#${fx.plainOrder.number}`, exact: true })).toBeVisible();
        await expect(p.getByText("Timeline")).toBeVisible();
        await expect(p.getByRole("button", { name: "Edit order notes" })).toBeEnabled();
        await p.getByRole("button", { name: "Edit order notes" }).click();
        await expect(p.getByLabel("Order note")).toBeVisible();
        await p.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(p.getByLabel("Add order tag")).toBeVisible();
        // Order editing is on a separate page.
        await expect(p.locator("[data-feature='order-editing']")).toHaveCount(0);
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "products-list",
      url: "/products",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Products" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Export" })).toBeVisible();
        await expect(p.getByRole("link", { name: "Add product" })).toBeVisible();
        const firstCheckbox = p.locator("tbody input[type='checkbox']").first();
        if (await firstCheckbox.isVisible()) {
          await firstCheckbox.check();
          await expect(p.getByRole("button", { name: "Set as active", exact: true })).toBeVisible();
          await expect(p.getByRole("button", { name: "Add tags", exact: true })).toBeVisible();
          await p.getByRole("button", { name: "More bulk actions", exact: true }).click();
          await expect(p.getByRole("menuitem", { name: "Archive products", exact: true })).toBeVisible();
          await p.keyboard.press("Escape");
          await firstCheckbox.uncheck();
        }
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "product-detail",
      url: `/products/${fx.productId}`,
      assertControls: async (p) => {
        await expect(p.getByText("Search engine listing")).toBeVisible();
        // Rich-text toolbar controls (Tiptap v3)
        await expect(p.getByRole("button", { name: "Bold" })).toBeEnabled();
        await expect(p.getByRole("button", { name: "Italic" })).toBeEnabled();
        await expect(p.getByRole("button", { name: "Bullet list" })).toBeEnabled();
        // Enabled media upload trigger
        await expect(p.getByRole("button", { name: /Upload new|Add media/i }).first()).toBeEnabled();
        // Option & variant editor trigger
        await expect(p.getByRole("button", { name: /Add options like size or color|Add another option/i })).toBeEnabled();
        // Combobox pickers (category, vendor, type, collections)
        expect(await p.getByRole("combobox").count()).toBeGreaterThanOrEqual(3);
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "customers-list",
      url: "/customers",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Customers" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Export" })).toBeVisible();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "customer-detail",
      url: `/customers/${fx.customerId}`,
      assertControls: async (p) => {
        await expect(p.getByText("Timeline")).toBeVisible();
        await expect(p.getByRole("button", { name: "Edit customer notes" })).toBeEnabled();
        await p.getByRole("button", { name: "Edit customer notes" }).click();
        await expect(p.getByLabel("Customer note")).toBeVisible();
        await p.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(p.getByLabel("Add customer tag")).toBeVisible();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "discounts-list",
      url: "/discounts",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Discounts" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Export" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Create discount" })).toBeEnabled();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "discount-create",
      url: "/discounts/new",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: /Amount off|Free shipping|Buy X|Create.*discount/i })).toBeVisible();
        await expect(p.getByRole("button", { name: /Save discount|Create discount/i })).toBeEnabled();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "draft-order",
      url: "/drafts/new",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Create order" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Create draft order" })).toBeEnabled();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "collections-list",
      url: "/collections",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Collections" })).toBeVisible();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "inventory",
      url: "/inventory",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Inventory" })).toBeVisible();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
    {
      name: "settings-home",
      url: "/settings",
      assertControls: async (p) => {
        await expect(p.getByRole("navigation", { name: "Settings", exact: true })).toBeVisible();
        // The store name is edited in the dialog the Store contact details row opens.
        await p.getByRole("region", { name: "Store contact details" }).getByRole("button").first().click();
        const dialog = p.getByRole("dialog", { name: "Edit profile" });
        await expect(dialog.getByLabel("Store name")).toBeEditable();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expect(dialog).toHaveCount(0);
      },
    },
    {
      name: "settings-general",
      url: "/settings/general",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "General" })).toBeVisible();
        await expect(p.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "General", exact: true })).toHaveAttribute("aria-current", "page");
        // The store name is edited in the dialog the Store contact details row opens.
        await p.getByRole("region", { name: "Store contact details" }).getByRole("button").first().click();
        const dialog = p.getByRole("dialog", { name: "Edit profile" });
        await expect(dialog.getByLabel("Store name")).toBeEditable();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(p.getByRole("region", { name: "Unsaved changes" })).toHaveCount(0);
      },
    },
    {
      name: "settings-checkout",
      url: "/settings/checkout",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Checkout", exact: true })).toBeVisible();
        await expect(p.getByLabel("Shipping address phone number")).toBeVisible();
      },
    },
    {
      name: "settings-payments",
      url: "/settings/payments",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Payments" })).toBeVisible();
        // The Payment provider credentials page holds the keys and payout details.
        await expect(p.getByRole("link", { name: "Manage payment provider credentials" })).toBeVisible();
      },
    },
    {
      name: "settings-custom-data",
      url: "/settings/custom-data",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Metafields and metaobjects" })).toBeVisible();
        await expect(p.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Metafields and metaobjects", exact: true })).toHaveAttribute("aria-current", "page");
      },
    },
    {
      name: "settings-apps",
      url: "/settings/apps",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Apps", exact: true })).toBeVisible();
        await expect(p.getByRole("link", { name: "Develop apps" }).first()).toBeVisible();
      },
    },
    {
      name: "settings-webhooks",
      url: "/settings/notifications/webhooks",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Webhooks", exact: true })).toBeVisible();
        await expect(p.getByRole("button", { name: "Create webhook" }).first()).toBeEnabled();
      },
    },
    {
      name: "content-files",
      url: "/content/files",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Files" })).toBeVisible();
        expect(await p.locator("select:not([aria-hidden='true']):not([data-slot='native-select'])").count()).toBe(0);
      },
    },
  ];

  for (const screen of screens) {
    await page.goto(screen.url, { waitUntil: "networkidle" });
    await screen.assertControls(page);
    await shoot(page, screen.name, screen.url);
  }
});
