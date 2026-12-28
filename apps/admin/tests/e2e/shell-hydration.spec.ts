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
    const search = page.getByRole("button", { name: "Search Commerce", exact: true });
    await expect(search).toHaveCount(1);
    await search.click();
    await expect(page.getByRole("dialog", { name: "Search Commerce" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Search Commerce" })).toBeFocused();
    await expect(page.getByText("Do", { exact: true })).toBeVisible();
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

test("Commerce search and account preferences follow the shared menus", async ({ page }) => {
  await signIn(page, loadFixture().keys.owner);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await page.getByRole("button", { name: "Search Commerce" }).click();
  const search = page.getByRole("dialog", { name: "Search Commerce" });
  await expect(search.getByText("Recent", { exact: true })).toBeVisible();
  await expect(search.getByText("Do", { exact: true })).toBeVisible();
  await expect(search.getByText("Create order", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  const account = page.locator("button.aui-frame__person");
  await account.click();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-ds-mode", "dark");
  await page.reload();
  await expect(root).toHaveAttribute("data-ds-mode", "dark");
  await account.click();
  await page.getByRole("menuitemradio", { name: "Auto" }).click();
  await expect(root).toHaveAttribute("data-ds-mode", "light");
  await page.reload();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root).toHaveAttribute("data-ds-mode", "dark");
});

test("account theme remembers Auto and follows the system", async ({ page }) => {
  await signIn(page, loadFixture().keys.owner);
  const account = page.getByRole("button", { name: /^Account,/ });
  const theme = (name: string) => page.getByRole("menuitemradio", { name, exact: true });
  await account.click();
  await theme("Dark").click();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-ds-mode", "dark");
  await theme("Auto").click();
  await expect(page.locator("html")).toHaveAttribute("data-ds-mode", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-ds-mode", "dark");
  await page.reload();
  await account.click();
  await expect(theme("Auto")).toHaveAttribute("aria-checked", "true");
});

test("Account remembers Auto and follows system changes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, loadFixture().keys.owner);
  await page.goto("/");
  const account = page.getByRole("button", { name: /^Account,/ });
  await account.click();
  await page.getByText("Dark", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-ds-mode", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ds-mode", "dark");
  await account.click();
  await page.getByText("Auto", { exact: true }).click();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute("data-ds-mode", colorScheme);
  }
});
