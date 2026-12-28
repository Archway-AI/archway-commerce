import { expect, test } from "@playwright/test";
import { ENGINE, engine, freshPaidOrder, loadFixture, signIn } from "./helpers.ts";

test.use({ trace: "off" });

for (const width of [1440, 1280, 640]) {
  test.describe(`Admin parity at ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("23 order actions, timeline and packing selection", async ({ page, request }) => {
      const fx = loadFixture();
      const order = await freshPaidOrder(request, fx);
      await signIn(page, fx.keys.owner);
      await page.goto(`/orders/${order.id}`);
      const more = page.getByRole("button", { name: "More actions" }).first();
      await more.press("Enter");
      await page.getByRole("menuitem", { name: "Cancel order" }).press("Enter");
      await expect(page.getByRole("dialog", { name: "Cancel order" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect.soft(more).toBeFocused({ timeout: 1500 });

      const timeline = page.getByRole("region", { name: "Timeline" });
      const placed = timeline.getByRole("button", { name: /placed the order$|^Order #\d+ placed$/ });
      await expect(placed).toBeVisible({ timeout: 3000 });
      const detail = placed.locator("..").getByText(/^By /);
      await expect(detail).toBeHidden();
      await placed.press("Enter");
      await expect(detail).toBeVisible();
      await placed.click();
      await expect(detail).toBeHidden();
      const post = timeline.getByRole("button", { name: "Post" });
      await timeline.getByLabel("Leave a comment").fill("  ");
      await expect(post).toBeDisabled();
      const note = `Dispatch-${"x".repeat(140)}`;
      await timeline.getByLabel("Leave a comment").fill(note);
      await post.click();
      await expect(timeline.getByTestId("timeline-comment")).toHaveText(note);
      await page.reload();
      await expect(page.getByRole("heading", { name: String(order.number), exact: true })).toBeVisible();
      await expect(placed).toBeVisible();
      await expect(timeline.getByTestId("timeline-comment")).toHaveText(note);
      expect.soft(await timeline.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

      await page.goto("/orders/packing-slips");
      const all = page.getByLabel("Select all rows");
      const choice = page.getByLabel(`Select order #${order.number}`, { exact: true });
      await choice.press("Space");
      await expect(page.getByRole("link", { name: "Print slips for 1 order" })).toHaveAttribute("href", `/api/packing-slips?orders=${order.number}`);
      await expect.soft(all).toBeChecked({ indeterminate: true, timeout: 1500 });
      await all.check();
      await expect(all).toBeChecked();
      await all.uncheck();
      await expect(choice).not.toBeChecked();
      await expect(page.getByRole("link", { name: /Print .*slips/ })).toHaveCount(0);
    });

    test("23 a cancelled order cannot be cancelled again from the menu or a saved link", async ({ page, request }) => {
      const fx = loadFixture();
      const order = await freshPaidOrder(request, fx);
      const cancel = await engine(request, fx.keys.owner, fx.orgId, "post", `/orders/${order.id}/cancel`, { reason: "customer", restock: true });
      expect(cancel.status).toBe(200);
      await signIn(page, fx.keys.owner);
      await page.goto(`/orders/${order.id}#cancel`);
      await expect(page.getByRole("heading", { name: `${order.number}` })).toBeVisible();
      await expect(page.getByTestId("page-actions").getByRole("button", { name: "More actions" })).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "Cancel order" })).toHaveCount(0);
      await expect(page.locator('.aui-frame__title-group [data-slot="badge"]').filter({ hasText: /^Cancelled$/ })).toBeVisible();
    });

    test("23 archive and reopen from More actions show the new status after reload", async ({ page, request }) => {
      const fx = loadFixture();
      const order = await freshPaidOrder(request, fx);
      await signIn(page, fx.keys.owner);
      await page.goto(`/orders/${order.id}`);
      const more = page.getByTestId("page-actions").getByRole("button", { name: "More actions" });
      const badge = page.locator('.aui-frame__title-group [data-slot="badge"]').filter({ hasText: /^Archived$/ });
      for (const name of ["Archive order", "Unarchive order"]) {
        await more.click();
        await page.getByRole("menuitem", { name, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: `${name} ${order.number}?`, exact: true });
        await dialog.getByRole("button", { name, exact: true }).press("Enter");
        const next = name === "Archive order" ? "Unarchive order" : "Archive order";
        await expect(page.getByRole("dialog", { name: `${next} ${order.number}?`, exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(more).toBeFocused();
        await page.reload();
        await expect.soft(badge).toHaveCount(name === "Archive order" ? 1 : 0, { timeout: 2000 });
      }
    });

    test("30 live view refreshes a rolling window and can be paused", async ({ page, request }) => {
      const fx = loadFixture() as ReturnType<typeof loadFixture> & { storefrontToken: string };
      await signIn(page, fx.keys.owner);
      await page.clock.install();
      await page.goto("/analytics");
      await page.getByRole("link", { name: "Live view" }).press("Enter");
      await expect(page.getByRole("heading", { name: "Live view" })).toBeVisible();
      await expect(page.getByText(/Last 5 minutes/).first()).toBeVisible();
      const count = page.getByRole("row").filter({ has: page.getByText("Page views", { exact: true }) }).getByRole("cell").nth(1);
      await expect(count).toHaveText(/^\d+$/);
      const initial = Number(await count.innerText());
      const pause = page.getByRole("button", { name: "Pause updates" });
      await pause.click();
      const resume = page.getByRole("button", { name: "Resume updates" });
      await expect(resume).toBeVisible();
      async function recordPageView() {
        const event = await request.post(`${ENGINE}/api/collect`, {
          headers: { "X-Shopify-Storefront-Access-Token": fx.storefrontToken },
          data: {
            consent: { analytics: true, marketing: false },
            events: [{ event_id: crypto.randomUUID(), name: "page_viewed", timestamp: new Date().toISOString() }],
          },
        });
        expect((await event.json()).accepted).toBe(1);
      }
      await recordPageView();
      await page.clock.fastForward(31_000);
      await expect(count).toHaveText(String(initial));
      await resume.press("Enter");
      await expect(count).toHaveText(String(initial + 1));
      await recordPageView();
      await page.clock.fastForward(31_000);
      await expect(count).toHaveText(String(initial + 2));
      await page.reload();
      await expect(count).toHaveText(String(initial + 2));
      await expect(pause).toBeVisible();
    });

    test("30 custom range survives report search, drilldown and CSV export", async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      const from = "2025-03-03";
      const to = "2025-03-10";
      const main = page.getByRole("main");
      await page.goto("/analytics");
      await main.getByText("More", { exact: true }).click();
      await main.locator("#anl-preset").click();
      await page.getByRole("option", { name: "Custom range" }).click();
      await main.getByLabel("From", { exact: true }).fill(from);
      await main.getByLabel("To", { exact: true }).fill(to);
      await page.getByRole("button", { name: "Apply" }).click();
      await expect(page).toHaveURL(/preset=custom/);
      await page.getByRole("link", { name: "Reports", exact: true }).and(page.locator('a[href^="/reports?"]')).click();
      await page.getByRole("button", { name: "Sales", exact: true }).click();
      await expect(page).toHaveURL(/category=Sales/);
      const search = main.getByLabel("Search reports");
      await search.fill("Sales over time");
      await search.press("Enter");
      await expect(page).toHaveURL(/q=Sales/);
      await page.reload();
      const report = page.getByRole("link", { name: "Sales over time", exact: true });
      await expect(report).toHaveAttribute("href", `/reports/sales-over-time?from=${from}&to=${to}`);
      await report.click();
      await expect(main.getByLabel("From", { exact: true })).toHaveValue(from);
      await expect(main.getByLabel("To", { exact: true })).toHaveValue(to);
      const href = await page.getByRole("link", { name: "Export CSV" }).getAttribute("href");
      expect(href).toContain(`from=${from}&to=${to}`);
      const csv = await page.request.get(href!);
      expect(csv.status()).toBe(200);
      expect((await csv.text()).trim().split(/\r?\n/)).toEqual([expect.stringMatching(/^date,currency,orders,.*total_sales$/)]);
      await main.getByText("More", { exact: true }).click();
      await main.locator("#rpt-preset").click();
      await page.getByRole("option", { name: "Last 30 days" }).click();
      await page.getByRole("button", { name: "Apply" }).click();
      await expect(page).toHaveURL(/preset=30d/);
      const recent = await page.getByRole("link", { name: "Export CSV" }).getAttribute("href");
      const populated = await page.request.get(recent!);
      expect(populated.status()).toBe(200);
      expect((await populated.text()).trim().split(/\r?\n/).length).toBeGreaterThan(1);
      await page.goto("/finance/payouts");
      await page.getByTestId("payout-row").filter({ hasText: "$38.39", visible: true }).getByRole("link").click();
      await expect(page).toHaveURL(/\/finance\/payouts\/[^/?]+$/);
      await expect(main.getByTestId("payout-title")).toHaveText("Paid");
      await expect(main.getByRole("region", { name: "Payout detail" }).getByText(/^on .+\./)).toBeVisible();
      await page.reload();
      await expect(page.getByRole("main").getByTestId("payout-summary").locator("div").filter({ has: page.getByText("Net", { exact: true }) }).locator("dd")).toHaveText("$38.39");
      await page.getByRole("searchbox", { name: "Search transactions", exact: true }).fill("refund");
      await page.getByRole("searchbox", { name: "Search transactions", exact: true }).press("Enter");
      await expect(main.getByTestId("transactions-table").getByRole("row")).toHaveCount(2);
    });
  });
}
