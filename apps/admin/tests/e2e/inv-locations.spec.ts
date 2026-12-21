import { expect, test } from "@playwright/test";
import { engine, loadFixture, shoot, signIn } from "./inv-helpers.ts";

type Loc = { id: string; name: string; isDefault: boolean; active: boolean; fulfillsOnlineOrders: boolean; stock?: { onHand: number } };
const locations = async () => (await engine<{ locations: Loc[] }>("GET", "/locations")).body.locations;

test.describe("INV locations", () => {
  test("add a location, make it default, refuse to deactivate it, then relocate its stock and deactivate", async ({ page }) => {
    const fx = loadFixture();
    const name = `Pop-up ${Date.now().toString(36)}`;
    await signIn(page, fx.keys.owner);

    // Settings has a Locations link; the list shows Default.
    await page.goto("/settings");
    await page.getByRole("link", { name: "Locations" }).click();
    await expect(page.getByRole("heading", { name: "Locations", level: 1 })).toBeVisible();
    // The first match is its row in All locations; the Default location card below names it again.
    await expect(page.getByRole("listitem").filter({ hasText: "Brooklyn warehouse" }).first()).toContainText("Default");
    await shoot(page, "locations-list");

    // Add a location.
    await page.getByRole("button", { name: "Add location" }).click();
    const add = page.getByRole("dialog", { name: "Add location" });
    await add.getByLabel("Location name").fill(name);
    await add.getByLabel("Country/region").selectOption("US");
    await add.getByLabel("Address", { exact: true }).fill("500 Congress Ave");
    await add.getByLabel("City").fill("Austin");
    await add.getByLabel("State/province").fill("TX");
    await add.getByLabel("Postal code").fill("78701");
    await shoot(page, "locations-new");
    await add.getByRole("button", { name: "Save" }).click();
    await expect(add.getByText("Location added.")).toBeVisible();
    await add.getByRole("button", { name: "Done" }).click();
    const row = page.getByRole("listitem").filter({ hasText: name });
    await expect(row).toContainText("Austin TX 78701, US");
    await expect(row).not.toContainText("Default");

    // Make it the default. Exactly one location is the default afterwards.
    await row.getByRole("link").click();
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
    await shoot(page, "locations-detail");
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Make default" }).click();
    await expect(page.getByText(`${name} is now your default location.`)).toBeVisible();
    await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(0);
    const afterDefault = await locations();
    expect(afterDefault.filter((l) => l.isDefault).map((l) => l.name)).toEqual([name]);

    // The default location cannot be deactivated: its page offers neither Make default nor Deactivate location.
    await expect(page.getByRole("menuitem", { name: "Deactivate location" })).toHaveCount(0);
    await shoot(page, "locations-deactivate-refused");

    // Hand the default back to Brooklyn.
    const brooklyn = afterDefault.find((l) => l.name === "Brooklyn warehouse")!;
    await page.goto(`/settings/locations/${brooklyn.id}`);
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Make default" }).click();
    await expect(page.getByText("Brooklyn warehouse is now your default location.")).toBeVisible();
    await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(0);

    // Put 5 mugs in the new location (setup through the engine), then deactivate it and move them to Brooklyn.
    const popup = (await locations()).find((l) => l.name === name)!;
    const mug = fx.variants.mug12;
    const brooklynBefore = (await engine<{ items: { levels: { onHand: number }[] }[] }>("GET", `/inventory/items?locationId=${brooklyn.id}&q=MUG-12`)).body.items[0]?.levels[0]?.onHand ?? 0;
    const adjust = await engine("POST", "/inventory/adjustments", { reason: "received", name: "available", changes: [{ delta: 5, inventoryItemId: mug, locationId: popup.id }] });
    expect(adjust.status).toBeLessThan(300);

    await page.goto("/settings/locations");
    await page.getByRole("listitem").filter({ hasText: name }).getByRole("link").click();
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Deactivate location" }).click();
    const move = page.getByRole("dialog", { name: "Deactivate location" });
    await expect(move.getByLabel(/Move its 5 units on hand to/)).toBeVisible();
    await move.getByLabel(/Move its 5 units on hand to/).selectOption({ label: "Brooklyn warehouse" });
    await shoot(page, "locations-deactivate-relocate");
    await move.getByRole("button", { name: "Deactivate" }).click();
    await expect(move.getByText("Location deactivated.")).toBeVisible();
    const brooklynAfter = (await engine<{ items: { levels: { onHand: number }[] }[] }>("GET", `/inventory/items?locationId=${brooklyn.id}&q=MUG-12`)).body.items[0]?.levels[0]?.onHand ?? 0;
    expect(brooklynAfter).toBe(brooklynBefore + 5);
    expect((await locations()).find((l) => l.id === popup.id)?.active).toBe(false);
    await shoot(page, "locations-detail-inactive");

    // The list marks it Inactive; activate it again.
    await move.getByRole("link", { name: "Done" }).click();
    await expect(page.getByRole("listitem").filter({ hasText: name })).toContainText("Inactive");
    await shoot(page, "locations-list-inactive");
    await page.getByRole("listitem").filter({ hasText: name }).getByRole("link").click();
    await expect(page.getByText("Inactive", { exact: true }).first()).toBeVisible();
    await page.getByRole("button", { name: "Activate location" }).click();
    await expect(page.getByText("Location activated.")).toBeVisible();
    await expect(page.getByRole("button", { name: "More actions" })).toBeVisible();
    expect((await locations()).find((l) => l.id === popup.id)?.active).toBe(true);

    // Leave the shop tidy for the next run: the new location holds no stock now, so it can be switched off again.
    expect((await engine("POST", `/locations/${popup.id}/deactivate`, {})).status).toBeLessThan(300);
  });

  test("edit the address and the online-orders switch with the save bar, and refuse to switch off the last fulfilling location", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const before = await locations();
    const brooklyn = before.find((l) => l.name === "Brooklyn warehouse")!;
    await page.goto(`/settings/locations/${brooklyn.id}`);

    // The address is edited in the "Edit address" dialog, opened from the Address row (the page shows a summary line). Done keeps the edit in the form,
    // which shows the save bar; Discard puts the old value back.
    const dialog = page.getByRole("dialog", { name: "Edit address" });
    const city = dialog.getByLabel("City");
    const openAddress = async () => {
      await expect(async () => {
        await page.getByRole("button", { name: /^Address/ }).click();
        await expect(dialog).toBeVisible({ timeout: 2000 });
      }).toPass();
    };
    await openAddress();
    const original = await city.inputValue();
    await city.fill("Queens");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("button", { name: /^Address/ })).toContainText("Queens");
    await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(page.getByRole("region", { name: "Unsaved changes" })).toHaveCount(0);
    await openAddress();
    await expect(city).toHaveValue(original);

    // Save a new city.
    const next = original === "Brooklyn" ? "Williamsburg" : "Brooklyn";
    await city.fill(next);
    await dialog.getByRole("button", { name: "Done" }).click();
    await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" }).click();
    // The page saves through the shared settings form, whose notice says "Saved" (f5de6347); the engine check below is the proof.
    await expect(page.getByRole("status").getByText("Saved", { exact: true })).toBeVisible();
    expect((await engine<{ location: { address: { city: string } } }>("GET", `/locations/${brooklyn.id}`)).body.location.address.city).toBe(next);

    // Switching off online orders on the only location that fulfils them is refused with a reason. Setup: every other active location stops fulfilling.
    const others = (await locations()).filter((l) => l.active && l.id !== brooklyn.id && l.fulfillsOnlineOrders);
    for (const l of others) expect((await engine("PATCH", `/locations/${l.id}`, { fulfillsOnlineOrders: false })).status).toBeLessThan(300);
    try {
      await page.reload();
      await page.getByRole("switch", { name: /Fulfill online orders/ }).uncheck();
      await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("alert").filter({ hasText: /online orders/i })).toBeVisible();
      await shoot(page, "locations-flag-refused");
      expect((await locations()).find((l) => l.id === brooklyn.id)?.fulfillsOnlineOrders).toBe(true);
    } finally {
      for (const l of others) await engine("PATCH", `/locations/${l.id}`, { fulfillsOnlineOrders: true });
    }
  });
});
