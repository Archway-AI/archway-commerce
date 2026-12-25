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
    // The title and the left column are in the server's own answer. A phone hides the column with CSS.
    const html = await response!.text();
    expect(html).toContain("<h1");
    expect(html).toMatch(/class="aui-frame__(menu|list)"/);
    const search = page.getByRole("button", { name: "Search store", exact: true });
    await expect(search).toHaveCount(1);
    await search.click();
    await expect(page.getByRole("dialog", { name: "Search store" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(search).toBeFocused();
    expect(errors).toEqual([]);

    await expect(page.locator(".aui-frame__column")).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator(".aui-frame__column")).toBeVisible();
    await expect(search).toHaveCount(1);
    expect(errors).toEqual([]);
  });
}
