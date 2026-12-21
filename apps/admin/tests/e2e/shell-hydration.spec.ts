import { expect, test } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

test.use({ viewport: { width: 390, height: 844 } });

for (const path of ["/settings", "/"]) {
  test(`Admin shell hydrates at mobile width on ${path}`, async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" ||
        (message.type() === "warning" && /hydrat|server rendered|did not match/i.test(message.text()))) {
        errors.push(message.text());
      }
    });

    // A document request exercises the server markup and first client render on this route.
    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    expect(await response!.text()).toContain('aria-label="Breadcrumb"');
    await expect(page.locator("[data-archway-shell]")).toHaveAttribute("data-viewport", "mobile");
    await expect(page.getByTestId("header-search-trigger")).toBeVisible();
    await expect(page.getByRole("button", { name: "Search", exact: true })).toHaveCount(1);
    await page.getByTestId("header-search-trigger").click();
    await expect(page.getByRole("dialog", { name: "Search store" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("header-search-trigger")).toBeFocused();
    expect(errors).toEqual([]);

    const crumbs = page.locator('header nav[aria-label="Breadcrumb"]');
    await expect(crumbs).toHaveCount(1);
    await expect(crumbs).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(crumbs).toBeVisible();
    await expect(page.getByRole("button", { name: "Search", exact: true })).toHaveCount(1);
    expect(errors).toEqual([]);
  });
}
