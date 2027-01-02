// Save from a stale tab and verify the conflict notice, Reload action and the other tab's saved change.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

const conflict = (page: Page) => page.getByRole("alert").filter({ hasText: "This page changed since you opened it" });
const saved = (page: Page) => page.getByText("Saved", { exact: true });
const baseURL = () => process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3751";

/** A second signed-in tab, in its own browser context so it has its own cookies. */
async function secondTab(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL: baseURL() });
  const page = await context.newPage();
  await signIn(page, loadFixture().keys.owner);
  return { page, close: () => context.close() };
}

test.describe("a stale tab cannot overwrite another tab's change", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  async function addRecipient(page: Page, address: string) {
    await page.getByRole("button", { name: "Add recipient" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add recipient" });
    await dialog.getByLabel("Email address").fill(address);
    await dialog.getByRole("button", { name: "Add recipient" }).click();
  }

  /** Takes the test's addresses off the list through the admin API (the page's own route), so a failed run leaves nothing behind. */
  async function dropRecipients(page: Page, addresses: string[]) {
    const read = await page.request.get("/api/admin/shop/details");
    const { staffNotificationAddresses: list, staffNotificationDigest: expectedDigest } = ((await read.json()) as { shop: { staffNotificationAddresses: string[]; staffNotificationDigest: string } }).shop;
    const keep = list.filter((a) => !addresses.includes(a));
    if (keep.length !== list.length) {
      const res = await page.request.patch("/api/admin/shop/details", {
        headers: { origin: new URL(page.url()).origin },
        data: { staffNotificationAddresses: keep, expectedDigest },
      });
      expect(res.ok()).toBe(true);
    }
  }

  test("H1 Staff recipients: tab B adds an address after tab A opened the page; A's add gets the conflict notice and B's address survives", async ({ page, browser }, info) => {
    const stamp = `${Date.now()}-${info.repeatEachIndex}`;
    const mine = `setd2-a-${stamp}@example.com`;
    const theirs = `setd2-b-${stamp}@example.com`;
    const b = await secondTab(browser);
    try {
      await page.goto("/settings/notifications/staff");
      await expect(page.getByRole("heading", { name: "Staff notifications", level: 1 })).toBeVisible();
      await b.page.goto("/settings/notifications/staff");
      await addRecipient(b.page, theirs);
      await expect(saved(b.page)).toBeVisible();

      // Tab A still shows the list from before B's save.
      await expect(page.getByRole("list", { name: "Recipients" }).getByText(theirs)).toHaveCount(0);
      await addRecipient(page, mine);
      await expect(conflict(page)).toBeVisible();
      await expect(conflict(page).getByRole("button", { name: "Reload" })).toBeVisible();
      await expect(saved(page)).toHaveCount(0);

      // B's address is still on the store's list, and A's was not written.
      await b.page.reload();
      const listB = b.page.getByRole("list", { name: "Recipients" });
      await expect(listB.getByText(theirs)).toBeVisible();
      await expect(listB.getByText(mine)).toHaveCount(0);

      // Reload brings A up to date; the same add then goes through and both addresses are kept.
      await conflict(page).getByRole("button", { name: "Reload" }).click();
      await expect(page.getByRole("list", { name: "Recipients" }).getByText(theirs)).toBeVisible();
      await addRecipient(page, mine);
      await expect(saved(page)).toBeVisible();
      await page.reload();
      const listA = page.getByRole("list", { name: "Recipients" });
      await expect(listA.getByText(theirs)).toBeVisible();
      await expect(listA.getByText(mine)).toBeVisible();
    } finally {
      await dropRecipients(page, [mine, theirs]);
      await b.close();
    }
  });

  test("H1 Staff recipients: a stale tab's remove is refused too", async ({ page, browser }, info) => {
    const stamp = `${Date.now()}-${info.repeatEachIndex}`;
    const first = `setd2-r1-${stamp}@example.com`;
    const second = `setd2-r2-${stamp}@example.com`;
    const b = await secondTab(browser);
    try {
      await page.goto("/settings/notifications/staff");
      await addRecipient(page, first);
      await expect(saved(page)).toBeVisible();
      await page.reload();
      await b.page.goto("/settings/notifications/staff");
      await addRecipient(b.page, second);
      await expect(saved(b.page)).toBeVisible();

      await page.getByRole("button", { name: `More actions for ${first}` }).click();
      await page.getByRole("menuitem", { name: "Remove" }).click();
      await expect(conflict(page)).toBeVisible();
      await b.page.reload();
      const listB = b.page.getByRole("list", { name: "Recipients" });
      await expect(listB.getByText(first)).toBeVisible();
      await expect(listB.getByText(second)).toBeVisible();
    } finally {
      await dropRecipients(page, [first, second]);
      await b.close();
    }
  });

  test("H2 Storefront filters: a rename in tab B, then a reorder in the stale tab A gets the conflict notice and the rename survives", async ({ page, browser }, info) => {
    const stamp = `${Date.now()}-${info.repeatEachIndex}`;
    const url = "/settings?section=filters";
    const rows = (p: Page) => p.locator("section[aria-label='Collection and search filters'] ul > li");
    const b = await secondTab(browser);
    let original = "";
    let renamed = false;
    try {
      await page.goto(url);
      await expect(page.getByRole("heading", { name: "Storefront filters", level: 1 })).toBeVisible();
      const defaults = page.getByRole("button", { name: "Add default filters" });
      if (await defaults.count()) await defaults.click();
      await expect(rows(page).first()).toBeVisible();
      await page.reload();
      original = await rows(page).first().getByRole("textbox").inputValue();
      const name = `Renamed ${stamp}`;

      await b.page.goto(url);
      await rows(b.page).first().getByRole("textbox").fill(name);
      await b.page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(saved(b.page)).toBeVisible();
      renamed = true;

      // Tab A still holds the old label. It moves the first filter down and saves.
      await page.getByRole("button", { name: `Move ${original} down` }).click();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(conflict(page)).toBeVisible();
      await expect(conflict(page).getByRole("button", { name: "Reload" })).toBeVisible();
      await expect(saved(page)).toHaveCount(0);

      // The rename is still saved, and the order is the one B saw.
      await b.page.reload();
      await expect(rows(b.page).first().getByRole("textbox")).toHaveValue(name);
      await conflict(page).getByRole("button", { name: "Reload" }).click();
      await expect(rows(page).first().getByRole("textbox")).toHaveValue(name);
    } finally {
      if (renamed) {
        await b.page.goto(url);
        await rows(b.page).first().getByRole("textbox").fill(original);
        await b.page.getByRole("button", { name: "Save", exact: true }).click();
        await expect(saved(b.page)).toBeVisible();
      }
      await b.close();
    }
  });
});
