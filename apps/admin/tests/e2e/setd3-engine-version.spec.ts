// Send stale writes directly to the engine and check that consecutive saves from one tab still succeed.
import { expect, test, type Page } from "@playwright/test";
import { conflict, frames, holdRefresh, loadFixture, signIn } from "./helpers.ts";

type Details = { shop: { staffNotificationAddresses: string[]; staffNotificationDigest: string; version: number } };
type FilterList = { filters: { key: string; label: string; enabled: boolean }[]; digest: string };

const writeHeaders = (page: Page) => ({ origin: new URL(page.url()).origin });
const saved = (page: Page) => page.getByText("Saved", { exact: true });

test.describe("the engine checks the version", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  const details = async (page: Page) => (await (await page.request.get("/api/admin/shop/details")).json()) as Details;

  test("Staff recipients: a write that carries an old digest is refused by the engine, and the list is not changed", async ({ page }, info) => {
    const mine = `setd3-direct-${Date.now()}-${info.repeatEachIndex}@example.com`;
    const before = await details(page);
    const ok = await page.request.patch("/api/admin/shop/details", { headers: writeHeaders(page), data: { staffNotificationAddresses: [...before.shop.staffNotificationAddresses, mine], expectedDigest: before.shop.staffNotificationDigest } });
    expect(ok.status()).toBe(200);
    try {
      const refused = await page.request.patch("/api/admin/shop/details", { headers: writeHeaders(page), data: { staffNotificationAddresses: ["setd3-stale@example.com"], expectedDigest: before.shop.staffNotificationDigest } });
      expect(refused.status()).toBe(409);
      expect(JSON.stringify(await refused.json())).toMatch(/Version conflict/);
      const now = await details(page);
      expect(now.shop.staffNotificationAddresses).toContain(mine);
      expect(now.shop.staffNotificationAddresses).not.toContain("setd3-stale@example.com");
    } finally {
      const now = await details(page);
      await page.request.patch("/api/admin/shop/details", { headers: writeHeaders(page), data: { staffNotificationAddresses: now.shop.staffNotificationAddresses.filter((a) => a !== mine), expectedDigest: now.shop.staffNotificationDigest } });
    }
  });

  test("Staff recipients: adding an address and removing it at once, before the page has refreshed, is not a conflict", async ({ page }, info) => {
    const mine = `setd3-quick-${Date.now()}-${info.repeatEachIndex}@example.com`;
    await page.goto("/settings/notifications/staff");
    await page.getByRole("button", { name: "Add recipient" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add recipient" });
    await dialog.getByLabel("Email address").fill(mine);
    await dialog.getByRole("button", { name: "Add recipient" }).click();
    await expect(saved(page)).toBeVisible();
    // No wait for the refresh: the next write must go out with the version the add answered with.
    await page.getByRole("button", { name: `More actions for ${mine}` }).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await expect(page.getByRole("list", { name: "Recipients" }).getByText(mine)).toHaveCount(0);
    await expect(conflict(page)).toHaveCount(0);
    await expect(saved(page)).toBeVisible();
    expect((await details(page)).shop.staffNotificationAddresses).not.toContain(mine);
  });

  test("Storefront filters: a write that carries an old digest is refused by the engine, and the list is not changed", async ({ page }) => {
    const before = (await (await page.request.get("/api/admin/filters/settings")).json()) as FilterList;
    expect(before.digest).toMatch(/^[0-9a-f]{64}$/);
    const same = before.filters.map(({ key, label, enabled }) => ({ key, label, enabled }));
    const first = same[0];
    test.skip(!first, "the list is empty");
    // A write with the current digest works and answers with a new one.
    const renamed = same.map((f, i) => (i === 0 ? { ...f, label: `${f.label}.` } : f));
    const ok = await page.request.put("/api/admin/filters/settings", { headers: writeHeaders(page), data: { filters: renamed, expectedDigest: before.digest } });
    expect(ok.status()).toBe(200);
    try {
      expect(((await ok.json()) as { digest: string }).digest).not.toBe(before.digest);
      const refused = await page.request.put("/api/admin/filters/settings", { headers: writeHeaders(page), data: { filters: same, expectedDigest: before.digest } });
      expect(refused.status()).toBe(409);
      expect(JSON.stringify(await refused.json())).toMatch(/Version conflict/);
      const now = (await (await page.request.get("/api/admin/filters/settings")).json()) as FilterList;
      expect(now.filters[0]?.label).toBe(`${first!.label}.`);
    } finally {
      const now = (await (await page.request.get("/api/admin/filters/settings")).json()) as FilterList;
      await page.request.put("/api/admin/filters/settings", { headers: writeHeaders(page), data: { filters: same, expectedDigest: now.digest } });
    }
  });

  test("Storefront filters: two saves in a row from one tab, before the page has refreshed, are not a conflict", async ({ page }, info) => {
    const url = "/settings?section=filters";
    const rows = page.locator("section[aria-label='Filters on collection and search pages'] ul > li");
    await page.goto(url);
    const defaults = page.getByRole("button", { name: "Add default filters" });
    if (await defaults.count()) await defaults.click();
    await expect(rows.first()).toBeVisible();
    await page.reload();
    const field = rows.first().getByRole("textbox");
    const original = await field.inputValue();
    const refresh = await holdRefresh(page, "/settings");
    try {
      await field.fill(`${original} ${info.repeatEachIndex}`);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(saved(page)).toBeVisible();
      // The refresh the first save asked for is held back, on every build: the page has not refreshed when the second save goes out.
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      // The second save must go out with the digest the first one answered with.
      await field.fill(original);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(conflict(page)).toHaveCount(0);
      await expect(saved(page)).toBeVisible();
      await refresh.release();
      await page.reload();
      await expect(rows.first().getByRole("textbox")).toHaveValue(original);
    } finally {
      await refresh.release();
      const now = (await (await page.request.get("/api/admin/filters/settings")).json()) as FilterList;
      if (now.filters[0] && now.filters[0].label !== original) {
        await page.request.put("/api/admin/filters/settings", { headers: writeHeaders(page), data: { filters: now.filters.map(({ key, label, enabled }, i) => ({ key, label: i === 0 ? original : label, enabled })), expectedDigest: now.digest } });
      }
    }
  });

  test("Storefront filters: an edit typed after Saved, before the page's refresh lands, is still there when it lands, and the Save bar stays", async ({ page }, info) => {
    const url = "/settings?section=filters";
    const rows = page.locator("section[aria-label='Filters on collection and search pages'] ul > li");
    await page.goto(url);
    const defaults = page.getByRole("button", { name: "Add default filters" });
    if (await defaults.count()) await defaults.click();
    await expect(rows.first()).toBeVisible();
    await page.reload();
    const field = rows.first().getByRole("textbox");
    const original = await field.inputValue();
    const first = `${original} a${info.repeatEachIndex}`;
    const second = `${original} b${info.repeatEachIndex}`;
    const save = page.getByRole("button", { name: "Save", exact: true });
    const refresh = await holdRefresh(page, "/settings");
    try {
      await field.fill(first);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      // The merchant keeps typing after "Saved" appeared. Then the page's data lands, and it holds the first save.
      await field.fill(second);
      await refresh.release();
      // The refresh has landed (the server holds `first`); give React the frame it needs to apply it, then look.
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      await expect(field).toHaveValue(second);
      await expect(save).toBeVisible();
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect(conflict(page)).toHaveCount(0);
      await page.reload();
      await expect(rows.first().getByRole("textbox")).toHaveValue(second);
    } finally {
      await refresh.release();
      const now = (await (await page.request.get("/api/admin/filters/settings")).json()) as FilterList;
      if (now.filters[0] && now.filters[0].label !== original) {
        await page.request.put("/api/admin/filters/settings", { headers: writeHeaders(page), data: { filters: now.filters.map(({ key, label, enabled }, i) => ({ key, label: i === 0 ? original : label, enabled })), expectedDigest: now.digest } });
      }
    }
  });

  test("General: another tab's change to a field this tab is typing in, landing in the refresh window, is a conflict, not an overwrite", async ({ page }, info) => {
    // Both tabs edit Prefix before the first tab finishes refreshing after a save.
    // The data that lands holds the other tab's Prefix. The form keeps what was typed, but it must not take the version it lands with and save over it.
    await page.goto("/settings/general");
    const prefix = page.getByLabel("Order number prefix", { exact: true });
    const suffix = page.getByLabel("Suffix", { exact: true });
    const save = page.getByRole("button", { name: "Save", exact: true });
    const shopNow = async () => (await (await page.request.get("/api/admin/shop")).json()) as { orderNumberFormatPrefix: string; orderNumberFormatSuffix: string; version: number };
    const original = await shopNow();
    const t = `${Date.now() % 100000}-${info.repeatEachIndex}`;
    const refresh = await holdRefresh(page, "/settings/general");
    try {
      await suffix.fill(`S${t}`);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      // The other tab changes the Prefix (its write answers 200), and this tab types its own Prefix without having seen it.
      const other = await page.request.patch("/api/admin/shop", { headers: writeHeaders(page), data: { orderNumberFormatPrefix: `B${t}`, expectedVersion: (await shopNow()).version } });
      expect(other.status()).toBe(200);
      await prefix.fill(`A${t}`);
      await refresh.release();
      await frames(page);
      // The edit is kept, the conflict is shown, and Save does not write over the other tab's Prefix.
      await expect(prefix).toHaveValue(`A${t}`);
      await expect(conflict(page)).toBeVisible();
      await save.click();
      await expect(conflict(page)).toBeVisible();
      await page.waitForTimeout(500);
      expect((await shopNow()).orderNumberFormatPrefix, "the other tab's Prefix is still the saved one").toBe(`B${t}`);
      // Reload drops the edit and shows the other tab's change.
      await conflict(page).getByRole("button", { name: "Reload" }).click();
      await expect(prefix).toHaveValue(`B${t}`);
      await expect(suffix).toHaveValue(`S${t}`);
      await expect(save).toBeDisabled();
      await expect(conflict(page)).toHaveCount(0);
    } finally {
      await refresh.release();
      const now = await shopNow();
      await page.request.patch("/api/admin/shop", { headers: writeHeaders(page), data: { orderNumberFormatPrefix: original.orderNumberFormatPrefix, orderNumberFormatSuffix: original.orderNumberFormatSuffix, expectedVersion: now.version } });
    }
  });

  test("Storefront filters: another tab's rename of a filter, landing in the refresh window while this tab edits the list, is a conflict, not a revert", async ({ page }, info) => {
    // Pairing an old edit with a new digest would overwrite the entire list.
    const rows = page.locator("section[aria-label='Filters on collection and search pages'] ul > li");
    await page.goto("/settings?section=filters");
    const defaults = page.getByRole("button", { name: "Add default filters" });
    if (await defaults.count()) await defaults.click();
    await expect(rows.nth(1)).toBeVisible();
    await page.reload();
    const first = rows.first().getByRole("textbox");
    const second = rows.nth(1).getByRole("textbox");
    const o1 = await first.inputValue();
    const o2 = await second.inputValue();
    const save = page.getByRole("button", { name: "Save", exact: true });
    const t = `${Date.now() % 100000}-${info.repeatEachIndex}`;
    const list = async () => (await (await page.request.get("/api/admin/filters/settings")).json()) as FilterList;
    const refresh = await holdRefresh(page, "/settings");
    try {
      await first.fill(`${o1} a${t}`);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      // Another tab renames the SECOND filter, and this tab types in the first again before the refresh lands.
      const now = await list();
      const other = await page.request.put("/api/admin/filters/settings", { headers: writeHeaders(page), data: { filters: now.filters.map(({ key, label, enabled }, i) => ({ key, label: i === 1 ? `${o2} OTHER${t}` : label, enabled })), expectedDigest: now.digest } });
      expect(other.status()).toBe(200);
      await first.fill(`${o1} b${t}`);
      await refresh.release();
      await frames(page);
      await expect(first).toHaveValue(`${o1} b${t}`);
      await expect(conflict(page)).toBeVisible();
      await save.click();
      await expect(conflict(page)).toBeVisible();
      await page.waitForTimeout(500);
      expect((await list()).filters[1]?.label, "the other tab's rename is still the saved one").toBe(`${o2} OTHER${t}`);
      await conflict(page).getByRole("button", { name: "Reload" }).click();
      await expect(second).toHaveValue(`${o2} OTHER${t}`);
      await expect(first).toHaveValue(`${o1} a${t}`);
      await expect(save).toHaveCount(0);
    } finally {
      await refresh.release();
      const now = await list();
      await page.request.put("/api/admin/filters/settings", { headers: writeHeaders(page), data: { filters: now.filters.map(({ key, label, enabled }, i) => ({ key, label: i === 0 ? o1 : i === 1 ? o2 : label, enabled })), expectedDigest: now.digest } });
    }
  });

  test("General: two saves in a row from one tab, before the page has refreshed, are not a conflict", async ({ page }, info) => {
    await page.goto("/settings/general");
    const prefix = page.getByLabel("Order number prefix", { exact: true });
    const original = await prefix.inputValue();
    const save = page.getByRole("button", { name: "Save", exact: true });
    const refresh = await holdRefresh(page, "/settings/general");
    try {
      await prefix.fill(`${original}${info.repeatEachIndex}a`);
      await save.click();
      await expect(saved(page)).toBeVisible();
      // The refresh is held back, so the page still carries the version it opened with: the second save must take the one PATCH /shop answered with.
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      await prefix.fill(original);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect(conflict(page)).toHaveCount(0);
      await refresh.release();
      await page.reload();
      await expect(page.getByLabel("Order number prefix", { exact: true })).toHaveValue(original);
    } finally {
      await refresh.release();
      const now = (await (await page.request.get("/api/admin/shop")).json()) as { orderNumberFormatPrefix: string; version: number };
      if (now.orderNumberFormatPrefix !== original) await page.request.patch("/api/admin/shop", { headers: writeHeaders(page), data: { orderNumberFormatPrefix: original, expectedVersion: now.version } });
    }
  });

  test("General and Staff recipients have their own guard: a recipient added while the General page is open does not make it stale, and the other way round", async ({ page }, info) => {
    const mine = `setd4-own-${Date.now()}-${info.repeatEachIndex}@example.com`;
    const save = page.getByRole("button", { name: "Save", exact: true });
    await page.goto("/settings/general");
    const prefix = page.getByLabel("Order number prefix", { exact: true });
    const original = await prefix.inputValue();
    try {
      // The General page is open, with the details version it was opened with. Another tab adds a recipient.
      const before = await details(page);
      const added = await page.request.patch("/api/admin/shop/details", { headers: writeHeaders(page), data: { staffNotificationAddresses: [...before.shop.staffNotificationAddresses, mine], expectedDigest: before.shop.staffNotificationDigest } });
      expect(added.status()).toBe(200);
      await prefix.fill(`${original}${info.repeatEachIndex}d`);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect(conflict(page)).toHaveCount(0);

      // The other way round: the Staff page is open, and another tab saves General.
      await page.goto("/settings/notifications/staff");
      await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
      await expect(page.getByRole("tab", { name: "Staff emails", selected: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Staff notifications", level: 3 })).toBeVisible();
      const now = (await (await page.request.get("/api/admin/shop")).json()) as { version: number };
      expect((await page.request.patch("/api/admin/shop", { headers: writeHeaders(page), data: { orderNumberFormatPrefix: original, expectedVersion: now.version } })).status()).toBe(200);
      await page.getByRole("button", { name: `More actions for ${mine}` }).click();
      await page.getByRole("menuitem", { name: "Remove" }).click();
      await expect(saved(page)).toBeVisible();
      await expect(conflict(page)).toHaveCount(0);
      expect((await details(page)).shop.staffNotificationAddresses).not.toContain(mine);
    } finally {
      const now = await details(page);
      if (now.shop.staffNotificationAddresses.includes(mine)) {
        await page.request.patch("/api/admin/shop/details", { headers: writeHeaders(page), data: { staffNotificationAddresses: now.shop.staffNotificationAddresses.filter((a) => a !== mine), expectedDigest: now.shop.staffNotificationDigest } });
      }
      const shop = (await (await page.request.get("/api/admin/shop")).json()) as { orderNumberFormatPrefix: string; version: number };
      if (shop.orderNumberFormatPrefix !== original) await page.request.patch("/api/admin/shop", { headers: writeHeaders(page), data: { orderNumberFormatPrefix: original, expectedVersion: shop.version } });
    }
  });
});
