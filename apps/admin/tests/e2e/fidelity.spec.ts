import { productAction } from "./product-delivery.ts";
// Fidelity screens at 1440 and 390 px wide, asserting real interactive controls on every screen before saving <screen>-<width>.png.
import { expect, test, type Page } from "@playwright/test";
import { customerTool, openDisclosure, loadFixture, shoot, signIn } from "./helpers.ts";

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
        await expect(p.getByRole("columnheader", { name: "Next step" })).toBeVisible();
        await p.getByRole("button", { name: "Choose columns" }).click();
        const fulfillment = p.getByRole("menuitemcheckbox", { name: "Fulfillment" });
        await expect(fulfillment).not.toBeChecked();
        await fulfillment.click();
        await expect(fulfillment).toBeChecked();
        await p.keyboard.press("Escape");
        await expect(p.getByRole("columnheader", { name: "Fulfillment" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Export" })).toBeVisible();
        await expect(p.getByRole("link", { name: "Create order" })).toBeVisible();
        const firstCheckbox = p.locator("tbody tr").first().getByRole("checkbox");
        if (await firstCheckbox.isVisible()) {
          await firstCheckbox.click();
          await expect(p.getByRole("link", { name: "Print packing slips" })).toBeVisible();
          await expect(p.getByRole("button", { name: "Archive orders", exact: true })).toBeVisible();
          await p.getByRole("button", { name: "More bulk actions" }).click();
          for (const name of ["Mark as fulfilled", "Capture payments", "Release hold", "Unarchive orders", "Add tags", "Show all selected"]) {
            await expect(p.getByRole("menuitem", { name, exact: true })).toBeVisible();
          }
          await p.keyboard.press("Escape");
          await firstCheckbox.click();
        }
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "order-detail",
      url: `/orders/${fx.plainOrder.number}`,
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: `${fx.plainOrder.number}`, exact: true })).toBeVisible();
        await expect(p.getByRole("heading", { name: "History", exact: true })).toBeVisible();
        const phoneMenu = p.getByTestId("page-actions").locator("summary:visible");
        if (await phoneMenu.isVisible()) {
          await phoneMenu.click();
          await p.getByRole("link", { name: "Order notes", exact: true }).click();
        } else {
          await p.getByRole("button", { name: "More actions", exact: true }).click();
          await p.getByRole("menuitem", { name: "Order notes", exact: true }).click();
        }
        await expect(p.getByRole("button", { name: "Edit order notes" })).toBeEnabled();
        await p.getByRole("button", { name: "Edit order notes" }).click();
        await expect(p.getByLabel("Order note")).toBeVisible();
        await p.getByRole("button", { name: "Cancel", exact: true }).click();
        await p.getByText("Add tag", { exact: true }).click();
        await expect(p.getByLabel("Add order tag")).toBeVisible();
        // Order editing is on a separate page.
        await expect(p.locator("[data-feature='order-editing']")).toHaveCount(0);
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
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
          await expect(p.getByRole("button", { name: "Archive products", exact: true })).toBeVisible();
          await expect(p.getByRole("button", { name: "Add tags", exact: true })).toBeVisible();
          await firstCheckbox.uncheck();
        }
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "product-detail",
      url: `/products/${fx.productId}`,
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Search results", exact: true })).toBeVisible();
        // Rich-text toolbar controls (Tiptap v3)
        await p.getByRole("textbox", { name: "Description", exact: true }).focus();
        await expect(p.getByRole("button", { name: "Bold" })).toBeEnabled();
        await expect(p.getByRole("button", { name: "Italic" })).toBeEnabled();
        await expect(p.getByRole("button", { name: "Bullet list" })).toBeEnabled();
        // Enabled media upload trigger
        await expect(p.getByRole("button", { name: /Upload new|Add media/i }).first()).toBeEnabled();
        await productAction(p, "Edit options");
        // Option & variant editor trigger
        await expect(p.getByRole("button", { name: /Add options like size or color|Add another option/i })).toBeEnabled();
        await productAction(p, "Category and tags");
        await expect(p.getByRole("combobox", { name: "Category", exact: true })).toBeEnabled();
        // Combobox pickers (category, vendor, type, collections)
        expect(await p.getByRole("combobox").count()).toBeGreaterThanOrEqual(3);
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "customers-list",
      url: "/customers",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Customers" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Export" })).toBeVisible();
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "customer-detail",
      url: `/customers/${fx.customerId}`,
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Notes and history" })).toBeVisible();
        await customerTool(p, "Notes and history");
        await expect(p.getByRole("button", { name: "Edit customer notes" })).toBeEnabled();
        await p.getByRole("button", { name: "Edit customer notes" }).click();
        await expect(p.getByLabel("Customer note")).toBeVisible();
        await p.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(p.getByLabel("Add customer tag")).toBeVisible();
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "discounts-list",
      url: "/discounts",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Discounts" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Export" })).toBeVisible();
        await expect(p.getByRole("button", { name: "New discount" })).toBeEnabled();
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "discount-create",
      url: "/discounts/new",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "New discount" })).toBeVisible();
        const save = p.getByRole("button", { name: "Save", exact: true });
        await expect(save).toBeDisabled();
        await p.getByRole("textbox", { name: "Code", exact: true }).fill("WELCOME15");
        await expect(save).toBeEnabled();
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "draft-order",
      url: "/drafts/new",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Create order" })).toBeVisible();
        await expect(p.getByRole("button", { name: "Create draft order" })).toBeEnabled();
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "collections-list",
      url: "/collections",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
        await expect(p.getByRole("link", { name: "Collections", exact: true })).toHaveAttribute("aria-current", "page");
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "inventory",
      url: "/inventory",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
        await expect(p.getByRole("link", { name: "Inventory", exact: true })).toHaveAttribute("aria-current", "page");
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
    {
      name: "settings-home",
      url: "/settings",
      assertControls: async (p) => {
        await expect(p.getByRole("navigation", { name: "Settings", exact: true })).toBeVisible();
        await p.locator("summary").filter({ hasText: /^More$/ }).click();
        await p.getByRole("button", { name: "Edit profile" }).click();
        const dialog = p.getByRole("dialog", { name: "Edit store profile" });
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
        await p.locator("summary").filter({ hasText: /^More$/ }).click();
        await p.getByRole("button", { name: "Edit profile" }).click();
        const dialog = p.getByRole("dialog", { name: "Edit store profile" });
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
        await expect(p.getByRole("heading", { name: "Checkout", level: 1 })).toBeVisible();
        await expect(p.getByLabel("Shipping address phone number")).toBeVisible();
      },
    },
    {
      name: "settings-payments",
      url: "/settings/payments",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Payments" })).toBeVisible();
        // The Payment provider credentials page holds the keys and payout details.
        await openDisclosure(p.getByRole("main"), "More");
        await expect(p.getByRole("link", { name: "Manage payment provider credentials" })).toBeVisible();
      },
    },
    {
      name: "settings-custom-data",
      url: "/settings/custom-data",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Custom fields" })).toBeVisible();
        await expect(p.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Custom fields", exact: true })).toHaveAttribute("aria-current", "page");
      },
    },
    {
      name: "settings-apps",
      url: "/settings/apps",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Apps and services", exact: true })).toBeVisible();
        await expect(p.getByRole("link", { name: "Develop apps" }).first()).toBeVisible();
      },
    },
    {
      name: "settings-webhooks",
      url: "/settings/notifications/webhooks",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
        await expect(p.getByRole("tab", { name: "Webhooks", selected: true })).toBeVisible();
        await expect(p.getByRole("button", { name: "Add destination" }).first()).toBeEnabled();
      },
    },
    {
      name: "content-files",
      url: "/content/files",
      assertControls: async (p) => {
        await expect(p.getByRole("heading", { name: "Content", level: 1 })).toBeVisible();
        await expect(p.getByRole("link", { name: "Files", exact: true })).toHaveAttribute("aria-current", "page");
        expect(await p.locator("select:not([aria-hidden='true'])").count()).toBe(0);
      },
    },
  ];

  for (const screen of screens) {
    await page.goto(screen.url, { waitUntil: "networkidle" });
    await screen.assertControls(page);
    await shoot(page, screen.name, screen.url);
  }
});
