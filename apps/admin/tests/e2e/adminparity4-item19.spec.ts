// ADMINPARITY4 Item 19 (P2): Shell — search de-duplication, store switcher, submenu discoverability,
// navigation collapse and focus, narrow drawer open/close/back at 1440x900, 1280x900, and 640x900.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, menuColumn, SHOTS_DIR, signIn } from "./helpers.ts";

const WIDTHS = [[1440, 900], [1280, 900]] as const;

async function shots(page: Page, slug: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${slug}-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("ADMINPARITY4 Item 19: Admin shell navigation, search and drawer", () => {
  test("one search button, the account menu, an open entry's pages, and the phone menu", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // 1. One search button. Escape closes its dialog and returns focus to it.
    const search = page.getByRole("button", { name: "Search Commerce", exact: true });
    await expect(search).toHaveCount(1);
    await search.click();
    const searchDialog = page.getByRole("dialog", { name: "Search Commerce" });
    await expect(searchDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(searchDialog).toBeHidden();
    await expect(search).toBeFocused();

    // 2. A standalone owner can open General settings from the account menu.
    const account = page.getByRole("button", { name: /^Account/ });
    await account.click();
    const settings = page.getByRole("menuitem", { name: "General settings", exact: true });
    await expect(settings).toBeVisible();
    await expect(settings).toHaveAttribute("href", "/settings/general");
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await expect(account).toBeFocused();

    // 3. An open entry lists its pages below the title.
    const menu = menuColumn(page);
    await expect(menu.getByRole("link", { name: "Collections", exact: true })).toHaveCount(0);
    await menu.getByRole("link", { name: "Products", exact: true }).click();
    const products = page.getByRole("navigation", { name: "Products pages" });
    await products.getByRole("link", { name: "Collections", exact: true }).click();
    await expect(page).toHaveURL(/\/collections$/);
    await expect(products.locator('a[aria-current="page"]')).toHaveText("Collections");
    await shots(page, "item19-shell-desktop");

    // 4. Narrow viewport (640x900): Open menu shows the navigation, and a choice closes it.
    await page.setViewportSize({ width: 640, height: 900 });
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    const phoneMenu = menuColumn(page);
    await expect(phoneMenu).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, "item19-shell-narrow-menu-640.png") });
    await phoneMenu.getByRole("link", { name: "Products", exact: true }).click();
    await expect(page).toHaveURL(/\/products$/);
    await expect(phoneMenu).toBeHidden();
    await products.getByRole("link", { name: "Gift cards", exact: true }).click();
    await expect(page).toHaveURL(/\/gift-cards$/);
    await expect(page.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
    await expect(products.getByRole("link", { name: "Gift cards" })).toHaveAttribute("aria-current", "page");

    await page.goBack();
    await expect(page).toHaveURL(/\/products$/);

    await page.goBack();
    await expect(page).toHaveURL(/\/collections$/);
  });
});
