// ADMINPARITY4 Item 19 (P2): Shell — search de-duplication, store switcher, submenu discoverability,
// navigation collapse and focus, narrow drawer open/close/back at 1440x900, 1280x900, and 640x900.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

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
  test("deduplicates search, exposes store switcher and submenu disclosure, handles collapse focus and narrow drawer", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // 1. Search de-duplication on expanded desktop: sidebar search visible, header search absent (count === 1)
    await expect(page.getByRole("button", { name: "Search", exact: true })).toHaveCount(1);
    await expect(page.getByTestId("sidebar-search-trigger")).toBeVisible();
    await expect(page.getByTestId("header-search-trigger")).toHaveCount(0);

    // Open search dialog, Escape closes and returns focus to sidebar search trigger
    const sidebarSearch = page.getByTestId("sidebar-search-trigger");
    await sidebarSearch.click();
    const searchDialog = page.getByRole("dialog", { name: "Search store" });
    await expect(searchDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(searchDialog).toBeHidden();
    await expect(sidebarSearch).toBeFocused();

    // 2. Store switcher opens menu with active store + Organization & stores, Escape closes and restores focus
    const switcher = page.getByRole("button", { name: /Switch organization/ });
    await expect(switcher).toBeVisible();
    await switcher.click();
    await expect(page.getByRole("menuitem", { name: "Organization & stores" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem", { name: "Organization & stores" })).toBeHidden();
    await expect(switcher).toBeFocused();

    // 3. Submenu discoverability: expand Products submenu from Home without navigating
    const productsToggle = page.getByRole("button", { name: "Toggle Products submenu" });
    await expect(productsToggle).toHaveAttribute("aria-expanded", "false");
    await productsToggle.click();
    await expect(productsToggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("nav-sub-products")).toBeVisible();
    await expect(page.getByRole("link", { name: "Collections" })).toBeVisible();
    await shots(page, "item19-shell-desktop");

    // 4. Sidebar collapse: collapses to icon rail, header search appears (still exactly 1 Search trigger!)
    const collapseBtn = page.getByRole("button", { name: "Toggle sidebar" });
    await collapseBtn.click();
    await expect(collapseBtn).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("sidebar-search-trigger")).toHaveCount(0);
    await expect(page.getByTestId("header-search-trigger")).toBeVisible();
    await expect(page.getByRole("button", { name: "Search", exact: true })).toHaveCount(1);
    await shots(page, "item19-shell-collapsed");

    // Expand back to full sidebar
    await collapseBtn.click();
    await expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("sidebar-search-trigger")).toBeVisible();
    await expect(page.getByTestId("header-search-trigger")).toHaveCount(0);

    // 5. Narrow viewport (640x900): single header search, drawer open, close, reopen, navigate via submenu, Back
    await page.setViewportSize({ width: 640, height: 900 });
    await expect(page.getByTestId("header-search-trigger")).toBeVisible();
    await expect(page.getByRole("button", { name: "Search", exact: true })).toHaveCount(1);

    const openNav = page.getByRole("button", { name: "Open navigation" });
    await openNav.click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, "item19-shell-narrow-drawer-640.png") });

    // Close via explicit Close navigation button inside drawer
    await drawer.getByRole("button", { name: "Close navigation" }).click();
    await expect(drawer).toBeHidden();

    // Reopen drawer, expand Orders submenu, click Drafts, verify drawer closes and navigates, then browser Back
    await openNav.click();
    await expect(drawer).toBeVisible();
    await drawer.getByRole("button", { name: "Toggle Orders submenu" }).click();
    await drawer.getByRole("link", { name: "Drafts" }).click();
    await expect(page).toHaveURL(/\/drafts$/);
    await expect(drawer).toBeHidden();

    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
  });
});
