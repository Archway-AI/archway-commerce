// The admin must run on Next's default browser targets (Chrome 111, Safari 16.4), which have no URL.parse (Chrome 126, Safari 18) and no URL.canParse.
// An init script deletes both before any page script runs, so a page that calls either one fails here the way it fails in an old browser.
// Next ships its own URL.canParse polyfill and adds it back, so only URL.parse is asserted to stay missing.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

const COULD_NOT_LOAD = /This page couldn.t load/i;

async function withoutNewUrlApis(page: Page) {
  await page.addInitScript(() => {
    const url = URL as unknown as Record<string, unknown>;
    delete url.parse;
    delete url.canParse;
  });
}

for (const width of [1440, 390]) {
  test.describe(`a browser without URL.parse at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 900 } });

    test("renders Orders and a Settings page, and Back still returns to the preceding page", async ({ page }) => {
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await signIn(page, loadFixture().keys.owner);
      await withoutNewUrlApis(page);

      await page.goto("/orders?status=open#order-list");
      expect(await page.evaluate(() => typeof URL.parse)).toBe("undefined");
      await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
      await expect(page.getByText(COULD_NOT_LOAD)).toHaveCount(0);

      if (width === 390) await page.getByRole("button", { name: /open (menu|navigation|sidebar)/i }).click();
      await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Settings", exact: true }).click();
      const settings = page.getByRole("navigation", { name: "Settings", exact: true });
      await expect(settings).toBeVisible();
      await expect(page.getByText(COULD_NOT_LOAD)).toHaveCount(0);
      await settings.getByRole("link", { name: "Payments", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeVisible();

      // The in-page Settings control returns to the page the user came from, with its query and fragment.
      if (width === 390) await page.getByRole("link", { name: "Settings", exact: true }).click();
      await expect(settings.getByRole("link", { name: "Back to admin", exact: true })).toHaveAttribute("href", "/orders?status=open#order-list");
      await settings.getByRole("link", { name: "Back to admin", exact: true }).click();
      await expect(page).toHaveURL(/\/orders\?status=open#order-list$/);
      await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();

      // Browser Back through the same history, then forward again.
      // At 390 px the history has one more entry: the Settings list the in-page control returned to before leaving Settings.
      await page.goBack();
      if (width === 390) {
        await expect(page).toHaveURL(/\/settings\?selected=payments$/);
        await expect(settings).toBeVisible();
      } else {
        await expect(page).toHaveURL(/\/settings\/payments$/);
        await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeVisible();
      }
      await page.goForward();
      await expect(page).toHaveURL(/\/orders\?status=open#order-list$/);
      await expect(page.getByText(COULD_NOT_LOAD)).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    });

    test("every other admin page renders", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await withoutNewUrlApis(page);
      for (const [url, title] of [["/", "Home"], ["/products", "Products"], ["/customers", "Customers"], ["/settings/general", "General"]] as const) {
        await page.goto(url);
        await expect(page.getByRole("heading", { name: title, level: 1 }), url).toBeVisible();
        await expect(page.getByText(COULD_NOT_LOAD), url).toHaveCount(0);
      }
    });
  });
}
