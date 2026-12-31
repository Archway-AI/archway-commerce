import { expect, test } from "@playwright/test";
import { engine, loadFixture, shoot, signIn } from "./inv-helpers.ts";

test.describe("INV transfers", () => {
  test("list, create, edit, ship, receive part, then cancel the rest", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // List: a draft made through the engine shows with names, not ids.
    const tag = `List check ${Date.now()}`;
    const seeded = await engine("POST", "/inventory/transfers", {
      originLocationId: fx.locations.brooklyn,
      destinationLocationId: fx.locations.downtown,
      referenceName: tag,
      lineItems: [{ inventoryItemId: fx.variants.mug16, quantity: 2 }],
    });
    expect(seeded.status).toBe(201);
    await page.goto("/inventory/transfers");
    await expect(page.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Inventory views" }).getByRole("link", { name: "Transfers", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("row", { name: new RegExp(tag) })).toContainText("Draft");
    await expect(page.getByRole("row", { name: new RegExp(tag) })).toContainText("Downtown store");
    await expect(page.getByRole("row", { name: new RegExp(tag) })).toContainText("Brooklyn warehouse");
    await expect(page.getByRole("row", { name: new RegExp(tag) }).getByRole("cell", { name: "2", exact: true })).toBeVisible();
    await shoot(page, "transfers-list");

    // Create: Brooklyn warehouse to Downtown store, two products.
    await page.getByRole("link", { name: "Create transfer" }).first().click();
    await expect(page.getByRole("heading", { name: "Create transfer" })).toBeVisible();
    await page.getByLabel("Destination").selectOption({ label: "Downtown store" });
    await page.getByLabel("Search products").fill("Tote");
    await page.getByRole("option", { name: /Canvas Tote Bag/ }).first().getByRole("button").click();
    await page.getByLabel("Search products").fill("MUG-12");
    await page.getByRole("option", { name: /Ceramic Mug/ }).first().getByRole("button").click();
    await page.getByLabel(/^Quantity of Canvas Tote Bag/).fill("6");
    await page.getByLabel(/^Quantity of Ceramic Mug/).fill("4");
    await page.getByLabel("Reference number").fill("PW-restock");
    await page.getByLabel("Note").fill("Created by the e2e run");
    await shoot(page, "transfers-new");
    await page.getByRole("button", { name: "Save transfer" }).click();

    // Detail of the new draft.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/#T\d+/);
    const name = (await page.getByRole("heading", { level: 1 }).textContent())!.trim();
    await expect(page.getByText("Draft", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("table", { name: "Items in this transfer" })).toContainText("Canvas Tote Bag");
    await expect(page.getByText("PW-restock")).toBeVisible();
    await shoot(page, "transfers-detail-draft");

    // Edit the draft: tote 6 -> 5.
    await page.getByRole("link", { name: "Edit" }).click();
    await expect(page.getByRole("heading", { name: `Edit ${name}` })).toBeVisible();
    await page.getByLabel(/^Quantity of Canvas Tote Bag/).fill("5");
    await shoot(page, "transfers-edit");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    await expect(page.getByRole("table", { name: "Items in this transfer" }).getByRole("row", { name: /Canvas Tote Bag/ })).toContainText("5");

    // Ship: the engine moves the stock; the status changes.
    const before = await engine<{ items: { levels: { onHand: number; incoming: number }[] }[] }>("GET", `/inventory/items?locationId=${fx.locations.downtown}&q=Canvas`);
    const incomingBefore = before.body.items[0]?.levels[0]?.incoming ?? 0;
    const onHandBefore = before.body.items[0]?.levels[0]?.onHand ?? 0;
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Mark in transit" }).click();
    await expect(page.getByText("In transit", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Receive inventory" })).toBeVisible();
    const after = await engine<{ items: { levels: { incoming: number }[] }[] }>("GET", `/inventory/items?locationId=${fx.locations.downtown}&q=Canvas`);
    expect(after.body.items[0]?.levels[0]?.incoming).toBe(incomingBefore + 5);
    await shoot(page, "transfers-detail-in-transit");

    // Receive part: accept 3 of the tote's 5, reject 1, leave the mug's 4 on the way.
    await page.getByRole("button", { name: "Receive inventory" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Receive inventory" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/^Accept Canvas Tote Bag/).fill("3");
    await dialog.getByLabel(/^Reject Canvas Tote Bag/).fill("1");
    await dialog.getByLabel(/^Accept Ceramic Mug/).fill("0");
    await shoot(page, "transfers-receive");
    await dialog.getByRole("button", { name: "Receive inventory" }).click();
    await expect(page.getByText("Partially received", { exact: true }).first()).toBeVisible();
    const items = page.getByRole("table", { name: "Items in this transfer" });
    await expect(items.getByRole("row", { name: /Canvas Tote Bag/ })).toContainText("Canvas Tote Bag");
    await expect(page.getByText("3 of 9 units received")).toBeVisible();

    // The destination now has 3 more on hand and 1 unit still on the way for the tote (5 - 3 - 1 rejected = 1 left; 4 of the mug's 4 are still out).
    const level = await engine<{ items: { levels: { onHand: number; incoming: number }[] }[] }>("GET", `/inventory/items?locationId=${fx.locations.downtown}&q=Canvas`);
    expect(level.body.items[0]?.levels[0]?.onHand).toBe(onHandBefore + 3);
    expect(level.body.items[0]?.levels[0]?.incoming).toBe(incomingBefore + 5 - 4);

    // Cancel the rest: what was not received goes back to Brooklyn.
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Cancel transfer" }).click();
    const cancel = page.getByRole("dialog", { name: `Cancel ${name}` });
    await cancel.getByRole("button", { name: "Cancel transfer" }).click();
    await expect(page.getByText("Canceled", { exact: true }).first()).toBeVisible();
    await shoot(page, "transfers-detail-canceled");
  });

  test("delete a draft", async ({ page }) => {
    const fx = loadFixture();
    const tag = `Delete me ${Date.now()}`;
    const made = await engine<{ inventoryTransfer: { id: string; name: string } }>("POST", "/inventory/transfers", {
      originLocationId: fx.locations.brooklyn,
      destinationLocationId: fx.locations.downtown,
      referenceName: tag,
      lineItems: [{ inventoryItemId: fx.variants.mug16, quantity: 1 }],
    });
    const { id, name } = made.body.inventoryTransfer;
    await signIn(page, fx.keys.owner);
    await page.goto(`/inventory/transfers/${id}`);
    await expect(page.getByRole("heading", { name })).toBeVisible();
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete transfer" }).click();
    await page.getByRole("dialog", { name: `Delete ${name}` }).getByRole("button", { name: "Delete transfer" }).click();
    // Level 1, but the owner acts directly: the transfer is gone and the list is shown again.
    await expect(page.getByRole("heading", { name: "Products", level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Inventory views" }).getByRole("link", { name: "Transfers", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("row", { name: new RegExp(tag) })).toHaveCount(0);
    expect((await engine("GET", `/inventory/transfers/${id}`)).status).toBe(404);
  });
});
