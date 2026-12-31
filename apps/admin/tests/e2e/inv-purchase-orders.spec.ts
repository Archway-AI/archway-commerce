import { expect, test, type Page } from "@playwright/test";
import { engine, loadFixture, shoot, signIn } from "./inv-helpers.ts";

type Level = { onHand: number; incoming: number };
type Po = { id: string; name: string; status: string; version: number };

/** What the engine says about an item at a location, for checking what a screen did. */
async function levelOf(locationId: string, sku: string): Promise<Level> {
  const res = await engine<{ items: { levels: Level[] }[] }>("GET", `/inventory/items?locationId=${locationId}&q=${sku}&includeUnstocked=true`);
  const level = res.body.items[0]?.levels[0];
  return { onHand: level?.onHand ?? 0, incoming: level?.incoming ?? 0 };
}

/** The On hand and Incoming cells of an item's row on the inventory screen (the screen a merchant checks after receiving). */
async function inventoryScreenRow(page: Page, locationId: string, sku: string): Promise<{ onHand: number; incoming: number }> {
  await page.goto(`/inventory/levels?location=${locationId}&q=${sku}`);
  const table = page.getByRole("table", { name: "Inventory" });
  const row = table.getByRole("row").filter({ hasText: sku });
  await expect(row).toHaveCount(1);
  const headers = await table.getByRole("columnheader").allInnerTexts();
  const cells = row.getByRole("cell");
  const at = async (header: string) => Number(await cells.nth(headers.findIndex((h) => h.trim() === header)).innerText());
  return { onHand: await at("In stock"), incoming: await at("On the way") };
}

/** A location of its own, so other specs moving stock in the shared shop cannot change the numbers a spec checks. */
async function makeDock(): Promise<{ id: string; name: string }> {
  const name = `Receiving dock ${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const created = await engine<{ location: { id: string } }>("POST", "/locations", { name, address: { countryCode: "US", city: "Newark" }, fulfillsOnlineOrders: false });
  expect(created.status).toBe(201);
  return { id: created.body.location.id, name };
}

const detailName = async (page: Page) => (await page.getByRole("heading", { level: 1 }).textContent())!.trim();

test.describe("INV purchase orders", () => {
  test("create a purchase order, order it, receive part and then the rest, and see stock change", async ({ page }) => {
    const fx = loadFixture();
    const supplier = `Acme Supply ${Date.now().toString(36)}`;
    const { id: dock, name: dockName } = await makeDock();
    await signIn(page, fx.keys.owner);

    const mugBefore = await levelOf(dock, "MUG-12");
    const toteBefore = await levelOf(dock, "TOTE-N");

    // The list, reached from the inventory tabs.
    await page.goto("/inventory");
    await page.getByRole("link", { name: "Purchase orders" }).first().click();
    await expect(page.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Inventory views" }).getByRole("link", { name: "Purchase orders", exact: true })).toHaveAttribute("aria-current", "page");
    await page.getByRole("button", { name: /^(More|Draft|Closed)$/ }).click();
    for (const tab of ["All", "Draft", "Ordered", "Partially received", "Received", "Closed"]) await expect(page.getByRole("tab", { name: tab, exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // Create: supplier, destination, CAD as the supplier's currency, two products with quantity and unit cost.
    await page.getByRole("link", { name: "Create purchase order" }).first().click();
    await expect(page.getByRole("heading", { name: "Create purchase order", level: 1 })).toBeVisible();
    await page.getByLabel("Supplier", { exact: true }).fill(supplier);
    await page.getByLabel("Supplier email").fill("orders@acme.example");
    await page.getByLabel("Destination").selectOption({ label: dockName });
    await page.getByLabel("Currency").selectOption("CAD");
    await page.getByLabel("Search products").fill("MUG-12");
    await page.getByRole("option", { name: /Ceramic Mug/ }).first().getByRole("button").click();
    await page.getByLabel("Search products").fill("TOTE-N");
    await page.getByRole("option", { name: /Canvas Tote Bag/ }).first().getByRole("button").click();
    await page.getByLabel(/^Quantity of Ceramic Mug/).fill("10");
    await page.getByLabel(/^Cost per unit of Ceramic Mug/).fill("3.25");
    await page.getByLabel(/^Quantity of Canvas Tote Bag/).fill("6");
    await page.getByLabel(/^Cost per unit of Canvas Tote Bag/).fill("8");
    await page.getByLabel("Estimated arrival").fill("2026-12-20");
    await page.getByLabel("Reference number").fill("PW-PO-1");
    await page.getByLabel("Payment terms").selectOption("Net 30");
    await page.getByLabel("Tags").fill("holiday, e2e");
    await page.getByLabel("Note to supplier").fill("Created by the e2e run");
    // Totals are in the PO currency: 10 x 3.25 + 6 x 8.00 = 80.50 CAD.
    await expect(page.getByLabel("Cost summary")).toContainText("16 units");
    await expect(page.getByLabel("Cost summary")).toContainText("CA$80.50");
    await shoot(page, "purchase-orders-new");
    await page.getByRole("button", { name: "Save as draft" }).click();

    // The draft's detail: items, summary and supplier cards.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/#PO\d+/);
    const name = await detailName(page);
    await expect(page.getByText("Draft", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("table", { name: "Items on this purchase order" })).toContainText("Ceramic Mug");
    await expect(page.getByRole("table", { name: "Items on this purchase order" })).toContainText("CA$3.25");
    await expect(page.getByLabel("Supplier", { exact: true }).last()).toContainText(supplier);
    await expect(page.getByLabel("Summary")).toContainText("Net 30");
    await expect(page.getByLabel("Summary")).toContainText("20 Dec");
    await expect(page.getByLabel("Summary")).toContainText("PW-PO-1");
    await expect(page.getByLabel("Summary")).toContainText(dockName);
    await shoot(page, "purchase-orders-detail-draft");

    // A draft changes no stock.
    expect(await levelOf(dock, "MUG-12")).toEqual(mugBefore);

    // Edit the draft: mugs 10 -> 8.
    await page.getByRole("link", { name: "Edit" }).click();
    await expect(page.getByRole("heading", { name: `Edit draft ${name}`, level: 1 })).toBeVisible();
    await expect(page.getByLabel(/^Quantity of Ceramic Mug/)).toHaveValue("10");
    await page.getByLabel(/^Quantity of Ceramic Mug/).fill("8");
    await shoot(page, "purchase-orders-edit");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    await expect(page.getByRole("table", { name: "Items on this purchase order" }).getByRole("row", { name: /Ceramic Mug/ })).toContainText("8");

    // Mark as ordered: the units become incoming at Brooklyn, and the inventory screen shows them.
    await page.getByRole("button", { name: "Mark as ordered" }).click();
    await expect(page.getByText("Ordered", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Receive items" })).toBeVisible();
    expect(await levelOf(dock, "MUG-12")).toEqual({ onHand: mugBefore.onHand, incoming: mugBefore.incoming + 8 });
    expect(await levelOf(dock, "TOTE-N")).toEqual({ onHand: toteBefore.onHand, incoming: toteBefore.incoming + 6 });
    await shoot(page, "purchase-orders-detail-ordered");

    // Receive part: accept 5 mugs, reject 1, and none of the totes yet.
    await page.getByRole("button", { name: "Receive items" }).click();
    const dialog = page.getByRole("dialog", { name: "Receive items" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/^Accept Ceramic Mug/).fill("5");
    await dialog.getByLabel(/^Reject Ceramic Mug/).fill("1");
    await dialog.getByLabel(/^Accept Canvas Tote Bag/).fill("0");
    await shoot(page, "purchase-orders-receive");
    await dialog.getByRole("button", { name: "Receive items" }).click();
    await expect(page.getByText("Partially received", { exact: true }).first()).toBeVisible();
    const received = page.getByRole("heading", { name: "Received", exact: true });
    await expect(received).toBeVisible();
    await expect(received.locator("..").getByText("5 of 14 · 1 rejected", { exact: true })).toBeVisible();
    const progress = page.getByRole("progressbar", { name: "Received", exact: true });
    await expect(progress).toHaveAttribute("aria-valuenow", "5");
    await expect(progress).toHaveAttribute("aria-valuemax", "14");
    await expect(page.getByRole("row", { name: /Ceramic Mug/ }).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "5");
    const mugMid = await levelOf(dock, "MUG-12");
    expect(mugMid.onHand).toBe(mugBefore.onHand + 5);
    expect(mugMid.incoming).toBe(mugBefore.incoming + 2);
    await shoot(page, "purchase-orders-detail-partial");

    // Receive the rest: the dialog starts from what is left (2 mugs, 6 totes).
    await page.getByRole("button", { name: "Receive items" }).click();
    const rest = page.getByRole("dialog", { name: "Receive items" });
    await expect(rest.getByLabel(/^Accept Ceramic Mug/)).toHaveValue("2");
    await expect(rest.getByLabel(/^Accept Canvas Tote Bag/)).toHaveValue("6");
    await rest.getByRole("button", { name: "Receive items" }).click();
    await expect(page.getByText("Received", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Receive items" })).toHaveCount(0);
    expect(await levelOf(dock, "MUG-12")).toEqual({ onHand: mugBefore.onHand + 7, incoming: mugBefore.incoming });
    expect(await levelOf(dock, "TOTE-N")).toEqual({ onHand: toteBefore.onHand + 6, incoming: toteBefore.incoming });
    await shoot(page, "purchase-orders-detail-received");

    // The inventory screen shows the same numbers the engine does.
    expect(await inventoryScreenRow(page, dock, "MUG-12")).toEqual({ onHand: mugBefore.onHand + 7, incoming: mugBefore.incoming });
    expect(await inventoryScreenRow(page, dock, "TOTE-N")).toEqual({ onHand: toteBefore.onHand + 6, incoming: toteBefore.incoming });

    // It is in the list, under Received, with its progress and a total in its own currency.
    await page.goto("/inventory/purchase-orders?status=RECEIVED");
    const row = page.getByRole("row", { name: new RegExp(name) });
    await expect(row).toContainText(supplier);
    await expect(row).toContainText(dockName);
    await expect(row).toContainText("13 of 14");
    await expect(row).toContainText("CA$");

    // Tidy up: the dock holds the stock it received, so it is deactivated with that stock moved to the default location.
    expect((await engine("POST", `/locations/${dock}/deactivate`, { destinationLocationId: fx.locations.brooklyn })).status).toBeLessThan(300);
  });

  test("close an ordered purchase order, delete a draft, and filter the list by status", async ({ page }) => {
    const fx = loadFixture();
    const { id: dock } = await makeDock();
    await signIn(page, fx.keys.owner);
    const body = (supplier: string, variant: string, quantity: number) => ({
      supplier: { name: supplier },
      destinationLocationId: dock,
      currencyCode: "USD",
      lineItems: [{ inventoryItemId: variant, quantity, unitCost: { amount: "4.00" } }],
    });
    const stamp = Date.now().toString(36);

    // Setup through the engine: one ordered purchase order, one draft.
    const ordered = (await engine<{ purchaseOrder: Po }>("POST", "/purchase-orders", body(`Close Me ${stamp}`, fx.variants.mug8, 5))).body.purchaseOrder;
    expect((await engine("POST", `/purchase-orders/${ordered.id}/order`, { expectedVersion: ordered.version })).status).toBeLessThan(300);
    const draft = (await engine<{ purchaseOrder: Po }>("POST", "/purchase-orders", body(`Delete Me ${stamp}`, fx.variants.mug16, 2))).body.purchaseOrder;
    const incomingBefore = (await levelOf(dock, "MUG-8")).incoming;

    // Close: from More actions, with a confirm; the incoming units go away.
    await page.goto(`/inventory/purchase-orders/${ordered.id}`);
    await expect(page.getByRole("heading", { name: ordered.name, level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Close purchase order" }).click();
    const confirm = page.getByRole("dialog", { name: `Close ${ordered.name}` });
    await expect(confirm).toContainText("stop counting as incoming");
    await confirm.getByRole("button", { name: "Close purchase order" }).click();
    await expect(page.getByText("Closed", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Receive items" })).toHaveCount(0);
    expect((await levelOf(dock, "MUG-8")).incoming).toBe(incomingBefore - 5);
    await shoot(page, "purchase-orders-detail-closed");

    // Filter: the Draft tab holds the draft and not the closed one.
    await page.goto("/inventory/purchase-orders");
    await page.getByRole("button", { name: /^(More|Draft|Closed)$/ }).click();
    await page.getByRole("tab", { name: "Draft", exact: true }).click();
    await expect(page).toHaveURL(/status=DRAFT/);
    await expect(page.getByRole("row", { name: new RegExp(draft.name) })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(ordered.name) })).toHaveCount(0);
    await page.getByRole("button", { name: /^(More|Draft|Closed)$/ }).click();
    await page.getByRole("tab", { name: "Closed", exact: true }).click();
    await expect(page.getByRole("row", { name: new RegExp(ordered.name) })).toContainText("Closed");
    await page.getByRole("button", { name: /^(More|Draft|Closed)$/ }).click();
    await page.getByRole("tab", { name: "All", exact: true }).click();
    await expect(page.getByRole("row", { name: new RegExp(ordered.name) })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(draft.name) })).toBeVisible();
    await shoot(page, "purchase-orders-list");

    // Delete the draft: it leaves the list.
    await page.getByRole("link", { name: draft.name }).click();
    await expect(page.getByRole("heading", { name: draft.name, exact: true, level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete draft" }).click();
    await page.getByRole("dialog", { name: `Delete ${draft.name}` }).getByRole("button", { name: "Delete draft" }).click();
    // Level 1: an owner's own delete either runs or waits for approval; both are shown in plain words.
    await expect(page.getByText(/Needs approval from an owner/).or(page.getByRole("navigation", { name: "Inventory views" }).getByRole("link", { name: "Purchase orders", exact: true }).and(page.locator('[aria-current="page"]')))).toBeVisible();
    if (page.url().endsWith("/inventory/purchase-orders")) await expect(page.getByRole("row", { name: new RegExp(draft.name) })).toHaveCount(0);

    // Tidy up: the dock holds no stock now, so it can be switched off.
    await engine("POST", `/locations/${dock}/deactivate`, {});
  });

  test("a purchase order that does not exist says so, and an empty search shows the empty state", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/inventory/purchase-orders?q=zzz-no-such-order");
    await expect(page.getByText("No purchase orders match this view.")).toBeVisible();
    await page.goto("/inventory/purchase-orders/01a24efa-0000-7000-8000-000000000000");
    await expect(page.getByText(/could not be found/i)).toBeVisible();
  });
});
