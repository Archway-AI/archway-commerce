import { expect, test } from "@playwright/test";
import { engine, loadFixture, shoot, signIn } from "./inv-helpers.ts";

type Level = { available: number; onHand: number; lowStockThreshold: number | null; unavailable: { damaged: number; total: number } };

async function levelOf(variantId: string, locationId: string): Promise<Level> {
  const res = await engine<{ inventoryLevels: Level[] }>("GET", `/inventory/levels?inventoryItemId=${variantId}&locationId=${locationId}`);
  const level = res.body.inventoryLevels[0];
  if (!level) throw new Error("no level");
  return level;
}

test.describe("INV inventory", () => {
  test("levels by location, adjust with a reason, move to damaged, set a low stock alert, read the history", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // All locations: totals, nothing editable, no ids or engine codes on screen.
    await page.goto("/inventory/levels");
    const main = page.getByRole("main");
    await expect(page.getByRole("heading", { name: "Inventory", level: 1 })).toBeVisible();
    await expect(main.getByRole("link", { name: "Transfers", exact: true })).toBeVisible();
    const table = main.getByRole("table", { name: "Inventory" });
    await expect(table.getByRole("row", { name: /Ceramic Mug.*12 oz/ })).toBeVisible();
    await expect(main.getByText("Choose a location to change quantities.")).toBeVisible();
    const text = await main.innerText();
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    expect(text).not.toMatch(/cm\.[a-z_]+\.[a-z_]+/);
    await shoot(page, "inventory-levels-all");

    // Pick Brooklyn warehouse: the quantities become editable.
    await main.getByLabel("Location").selectOption({ label: "Brooklyn warehouse" });
    await expect(page).toHaveURL(/location=/);
    const mug12 = () => table.getByRole("row", { name: /Ceramic Mug.*12 oz/ });
    const availBefore = (await levelOf(fx.variants.mug12, fx.locations.brooklyn)).available;
    await expect(mug12().getByLabel(/^Available, Ceramic Mug/)).toHaveValue(String(availBefore));

    // Adjust available by +5 with the reason "Cycle count".
    await mug12().getByLabel(/^Available, Ceramic Mug/).fill(String(availBefore + 5));
    await expect(page.getByRole("region", { name: "Unsaved changes" })).toContainText("1 unsaved change");
    await page.getByRole("region", { name: "Unsaved changes" }).getByLabel("Reason").selectOption({ label: "Cycle count" });
    await shoot(page, "inventory-levels-location-editing");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(main.getByText("Quantity updated.")).toBeVisible();
    await expect(mug12().getByLabel(/^Available, Ceramic Mug/)).toHaveValue(String(availBefore + 5));
    expect((await levelOf(fx.variants.mug12, fx.locations.brooklyn)).available).toBe(availBefore + 5);

    // Move 2 from available to damaged.
    const before = await levelOf(fx.variants.mug12, fx.locations.brooklyn);
    await mug12().getByRole("button", { name: /^Move quantity/ }).click();
    const move = page.getByRole("dialog", { name: "Move quantity" });
    await expect(move).toContainText("Brooklyn warehouse");
    await move.getByLabel("From").selectOption({ value: "available" });
    await move.getByLabel("To").selectOption({ value: "damaged" });
    await move.getByLabel("Quantity").fill("2");
    await move.getByLabel("Reason").selectOption({ label: "Damaged" });
    await shoot(page, "inventory-move-dialog");
    await move.getByRole("button", { name: "Move" }).click();
    await expect(main.getByText("Quantities moved.")).toBeVisible();
    const after = await levelOf(fx.variants.mug12, fx.locations.brooklyn);
    expect(after.available).toBe(before.available - 2);
    expect(after.unavailable.damaged).toBe(before.unavailable.damaged + 2);
    expect(after.onHand).toBe(before.onHand); // moving between states never changes the total
    await expect(mug12()).toContainText(String(after.unavailable.total));

    // Moving more than is in the state is refused in plain words and changes nothing.
    await mug12().getByRole("button", { name: /^Move quantity/ }).click();
    const again = page.getByRole("dialog", { name: "Move quantity" });
    await again.getByLabel("Quantity").fill("9999");
    await again.getByRole("button", { name: "Move" }).click();
    await expect(again.getByRole("alert")).toContainText("Only");
    await again.getByRole("button", { name: "Cancel" }).click();

    // Edit the low stock alert of the 16 oz mug.
    await table.getByRole("row", { name: /Ceramic Mug.*16 oz/ }).getByRole("button", { name: /^Low stock alert/ }).click();
    const alert = page.getByRole("dialog", { name: "Low stock alert" });
    await alert.getByLabel(/Alert when available/).fill("20");
    await alert.getByRole("button", { name: "Save" }).click();
    await expect(main.getByText("Low stock alert saved.")).toBeVisible();
    expect((await levelOf(fx.variants.mug16, fx.locations.brooklyn)).lowStockThreshold).toBe(20);
    await page.getByRole("tab", { name: "Low stock" }).click();
    await expect(page.getByRole("table", { name: "Inventory" }).getByRole("row", { name: /Ceramic Mug.*16 oz/ })).toBeVisible();
    await expect(page.getByRole("table", { name: "Inventory" }).getByRole("row", { name: /Ceramic Mug.*12 oz/ })).toHaveCount(0);
    await shoot(page, "inventory-levels-low-stock");

    // Item detail: levels at both locations and the history with who, what and why.
    await page.goto(`/inventory/items/${fx.variants.mug12}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Ceramic Mug");
    await expect(page.getByRole("table", { name: "Quantities by location" })).toContainText("Downtown store");
    const history = page.getByRole("table", { name: "Adjustment history" });
    await expect(history.getByRole("row", { name: /Cycle count/ }).first()).toContainText("Olive Owner");
    await expect(history.getByRole("row", { name: /Cycle count/ }).first()).toContainText("Available +5");
    await expect(history.getByRole("row", { name: /Damaged/ }).first()).toContainText("Damaged +2");
    await expect(history.getByRole("row", { name: /Damaged/ }).first()).toContainText("Today at");
    await shoot(page, "inventory-item");

    // Adjust from the item page (Downtown): set available to 1 less, reason Shrinkage.
    const downBefore = (await levelOf(fx.variants.mug12, fx.locations.downtown)).available;
    await page.getByRole("button", { name: "Adjust available at Downtown store" }).click();
    const adjust = page.getByRole("dialog", { name: "Adjust available" });
    await adjust.getByLabel("Available").fill(String(downBefore - 1));
    await adjust.getByLabel("Reason").selectOption({ label: "Shrinkage" });
    await adjust.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("table", { name: "Adjustment history" }).getByRole("row", { name: /Shrinkage/ }).first()).toContainText("Available −1");
    // The ledger holds the change with who made it (the shared dev data can move under us, so read the row, not the running total).
    const ledger = await engine<{ adjustments: { reason: string; onHandDelta: number; actor: string | null; locationId: string }[] }>("GET", `/inventory/adjustments?inventoryItemId=${fx.variants.mug12}&limit=100`);
    const row = ledger.body.adjustments.find((a) => a.reason === "shrinkage" && a.locationId === fx.locations.downtown);
    expect(row).toMatchObject({ onHandDelta: -1, actor: "Olive Owner" });
  });

  test("a staff change that needs approval says so and changes nothing", async ({ page }) => {
    const fx = loadFixture();
    const before = await levelOf(fx.variants.teeSmall, fx.locations.brooklyn);
    // Level 1 action as staff: deleting a transfer waits for an owner.
    const made = await engine<{ inventoryTransfer: { id: string } }>("POST", "/inventory/transfers", {
      originLocationId: fx.locations.brooklyn,
      destinationLocationId: fx.locations.downtown,
      referenceName: "Staff delete",
      lineItems: [{ inventoryItemId: fx.variants.teeSmall, quantity: 1 }],
    });
    await signIn(page, fx.keys.staff);
    await page.goto(`/inventory/transfers/${made.body.inventoryTransfer.id}`);
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete transfer" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete transfer" }).click();
    const main = page.getByRole("main");
    await expect(main.getByText("Needs approval from an owner")).toBeVisible();
    await expect(main.getByText("Nothing has changed yet")).toBeVisible();
    await shoot(page, "transfers-needs-approval");
    const still = await engine("GET", `/inventory/transfers/${made.body.inventoryTransfer.id}`);
    expect(still.status).toBe(200);
    expect((await levelOf(fx.variants.teeSmall, fx.locations.brooklyn)).available).toBe(before.available);
  });
});
