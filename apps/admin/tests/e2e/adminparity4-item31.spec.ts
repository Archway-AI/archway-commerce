// ADMINPARITY4 Item 31 (P2): Settings rail — accessible Back labels, preserved selected section & scroll
// across group and child navigation, narrow index/detail, deep-link anchors, settings search with clear/empty/Escape, and return to origin.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, openSettings, SHOTS_DIR, signIn } from "./helpers.ts";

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

test.describe("ADMINPARITY4 Item 31: Settings rail, search, scroll, deep-links, narrow & return", () => {
  test("verifies search clear/empty/Escape, scroll & active preservation across child routes, deep-link anchor, narrow index/detail, and return to origin", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // Originate from Analytics so we can verify return-to-origin later
    await page.goto("/analytics");
    await expect(page.getByRole("heading", { name: "Analytics" })).toBeVisible();
    await openSettings(page);
    await expect(page).toHaveURL(/\/settings$/);

    const rail = page.getByRole("navigation", { name: "Settings", exact: true });
    const backToAdmin = rail.getByRole("link", { name: "Commerce", exact: true });
    await expect(backToAdmin).toHaveAttribute("href", "/analytics");

    // 1. Settings search: keyword match, empty state + Clear search button, and Escape clear
    await rail.getByText("More", { exact: true }).click();
    const search = rail.getByRole("searchbox", { name: "Search settings" });
    await search.fill("webhooks");
    await expect(rail.getByRole("link", { name: "Notifications", exact: true })).toBeVisible();
    await expect(rail.getByRole("button", { name: "Clear settings search" })).toBeVisible();
    await rail.getByRole("button", { name: "Clear settings search" }).click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();

    await search.fill("zzz-no-setting-here");
    await expect(rail.getByText("No matching settings.")).toBeVisible();
    await rail.getByRole("button", { name: "Clear search" }).click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();

    await search.fill("packing slips");
    await expect(rail.getByRole("link", { name: "Shipping and locations", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();

    // 2. Preserve scroll position and active selection across group and child routes
    await page.setViewportSize({ width: 1280, height: 420 });
    const scroller = page.getByTestId("settings-rail-scroll");
    const notificationsLink = rail.getByRole("link", { name: "Notifications", exact: true });
    await notificationsLink.scrollIntoViewIfNeeded();
    const scrolledBefore = await scroller.evaluate((el) => el.scrollTop);
    expect(scrolledBefore).toBeGreaterThan(100);

    await notificationsLink.click();
    await expect(page).toHaveURL(/\/settings\/notifications$/);
    await expect(notificationsLink).toHaveAttribute("aria-current", "page");
    const scrolledAfter = await scroller.evaluate((el) => el.scrollTop);
    expect(Math.abs(scrolledAfter - scrolledBefore)).toBeLessThan(20);

    // Navigate to child route (/settings/notifications/webhooks) -> Notifications stays selected AND scroll position is preserved across reload!
    await page.goto("/settings/notifications/webhooks");
    await expect(rail.getByRole("link", { name: "Notifications", exact: true })).toHaveAttribute("aria-current", "page");
    await expect.poll(async () => scroller.evaluate((el) => el.scrollTop), { timeout: 5000 }).toBeGreaterThan(scrolledBefore - 20);
    const scrolledAfterChildReload = await scroller.evaluate((el) => el.scrollTop);
    expect(Math.abs(scrolledAfterChildReload - scrolledBefore)).toBeLessThan(20);

    // Navigate to shipping child route (/settings/local-delivery) -> Shipping and delivery stays selected!
    await page.goto("/settings/local-delivery");
    await expect(rail.getByRole("link", { name: "Shipping and locations", exact: true })).toHaveAttribute("aria-current", "page");
    await shots(page, "item31-settings-rail-desktop");

    // 3. Deep-link anchor (#archway-commerce)
    await page.goto("/settings#archway-commerce");
    await expect(page.locator("#archway-commerce")).toBeVisible();

    // 4. Narrow viewport (640x900): the title bar goes back to Settings; clicking opens Settings index with selected item highlighted
    await page.setViewportSize({ width: 640, height: 900 });
    await page.goto("/settings/locations");
    const backToSettings = page.getByRole("link", { name: "Back to Settings", exact: true });
    await expect(backToSettings).toBeVisible();
    await expect(page.getByRole("heading", { name: "Locations", level: 1 })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS_DIR, "item31-settings-narrow-detail-640.png") });
    await backToSettings.click();
    await expect(page).toHaveURL(/\/settings\?selected=locations/);
    await expect(rail.getByRole("link", { name: "Locations", exact: true })).toHaveAttribute("aria-current", "page");
    await page.screenshot({ path: path.join(SHOTS_DIR, "item31-settings-narrow-index-640.png") });

    // 5. Return to origin: navigate from /orders into Settings and click Commerce -> lands back on /orders
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/orders");
    await openSettings(page);
    await expect(page).toHaveURL(/\/settings$/);
    await expect(rail.getByRole("link", { name: "Commerce", exact: true })).toHaveAttribute("href", "/orders");
    await rail.getByRole("link", { name: "Commerce", exact: true }).click();
    await expect(page).toHaveURL(/\/orders$/);
  });
});
