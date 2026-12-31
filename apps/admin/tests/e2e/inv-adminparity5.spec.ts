import { expect, test, type Page } from "@playwright/test";
import { engine, loadFixture, signIn } from "./inv-helpers.ts";

test.use({ trace: "off" });

async function dismissAction(page: Page, name: string) {
  const more = page.getByRole("button", { name: "More", exact: true });
  await more.press("ArrowDown");
  if (name === "Cancel transfer") {
    await expect(page.getByRole("menuitem", { name: "Mark in transit" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
  }
  const item = page.getByRole("menuitem", { name });
  await expect(item).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(item).toBeHidden();
  await expect(more).toBeFocused();
  await more.click();
  await item.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(more).toBeFocused();
}

async function onHand(locationId: string, sku: string) {
  const stock = await engine<{ items: { levels: { onHand: number }[] }[] }>(
    "GET", `/inventory/items?locationId=${locationId}&q=${sku}&includeUnstocked=true`,
  );
  expect(stock.status).toBe(200);
  return stock.body.items[0]!.levels[0]?.onHand ?? 0;
}

for (const width of [1440, 1280, 640]) {
  test.describe(`25 Inventory at ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });

    for (const kind of ["Transfers", "Purchase orders"] as const) {
      test(`${kind} filter, dismiss actions, validate and partially receive`, async ({ page }) => {
        const fx = loadFixture();
        const tag = `Dock ${Date.now()}`;
        const transfer = kind === "Transfers";
        const item = { inventoryItemId: fx.variants.mug8, quantity: 3 };
        const { brooklyn, downtown } = fx.locations;
        const before = await onHand(downtown, "MUG-8");
        const destinationLocationId = brooklyn;
        const created = transfer
          ? await engine<{ inventoryTransfer: { name: string } }>("POST", "/inventory/transfers", {
              originLocationId: downtown, destinationLocationId, referenceName: tag, lineItems: [item],
            })
          : await engine<{ purchaseOrder: { name: string } }>("POST", "/purchase-orders", {
              supplier: { name: tag }, destinationLocationId, currencyCode: "USD", lineItems: [{ ...item, unitCost: { amount: "4.00" } }],
            });
        expect(created.status).toBe(201);
        const name = "inventoryTransfer" in created.body ? created.body.inventoryTransfer.name : created.body.purchaseOrder.name;
        await signIn(page, fx.keys.owner);
        await page.goto("/inventory");
        const view = page.getByRole("navigation", { name: "Inventory views" }).getByRole("link", { name: kind });
        await view.click();
        await expect(view).toHaveAttribute("aria-current", "page");
        await expect(page.getByRole("searchbox", { name: `Search ${kind.toLowerCase()}` })).toBeVisible();
        await page.getByRole("button", { name: /^(More|Draft|Closed)$/ }).click();
        await page.getByRole("tab", { name: "Draft" }).click();
        await page.getByRole("button", { name: "Draft", exact: true }).click();
        await expect(page.getByRole("tab", { name: "Draft", selected: true })).toBeVisible();
        await page.keyboard.press("Escape");
        const search = page.getByRole("searchbox", { name: `Search ${kind.toLowerCase()}` });
        await search.fill(tag);
        await search.press("Enter");
        await expect(page).toHaveURL(/q=Dock/);
        await page.getByRole("button", { name: /^(More|Draft|Closed)$/ }).click();
        await expect(page.getByRole("tab", { name: "Draft", selected: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await page.getByRole("link", { name, exact: true }).press("Enter");
        await page.getByRole("link", { name: "Edit", exact: true }).click();
        const destination = page.getByLabel("Destination", { exact: true });
        await expect(destination).toHaveValue(brooklyn);
        await destination.selectOption(downtown);
        const save = page.getByRole("button", { name: "Save", exact: true });
        if (transfer) {
          await save.click();
          await expect(page.getByRole("alert").filter({ hasText: "different locations" })).toBeVisible();
          await page.getByLabel("Origin", { exact: true }).selectOption(brooklyn);
        }
        await save.click();
        await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
        await dismissAction(page, transfer ? "Cancel transfer" : "Delete draft");
        if (transfer) await page.getByRole("button", { name: "More", exact: true }).click();
        await page.getByRole(transfer ? "menuitem" : "button", { name: transfer ? "Mark in transit" : "Mark as ordered" }).click();
        const receive = transfer ? "Receive inventory" : "Receive items";
        const trigger = page.getByRole("button", { name: receive });
        await trigger.click();
        const dialog = page.getByRole("dialog", { name: receive });
        const accept = dialog.getByLabel(/^Accept Ceramic Mug/);
        await accept.fill("0");
        await dialog.getByRole("button", { name: receive }).click();
        await expect(dialog.getByRole("alert")).toContainText("Enter how many units arrived");
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
        await trigger.click();
        await expect(accept).toHaveValue("3");
        await accept.fill("1");
        await dialog.getByRole("button", { name: receive }).click();
        await expect(page.getByText("Partially received", { exact: true }).first()).toBeVisible();
        await page.reload();
        if (transfer) {
          await expect(page.getByRole("main").getByText("1 of 3 units received")).toBeVisible();
        } else {
          const received = page.getByRole("heading", { name: "Received", exact: true });
          await expect(received).toBeVisible();
          const progress = page.getByRole("progressbar", { name: "Received", exact: true });
          await expect(progress).toHaveAttribute("aria-valuenow", "1");
          await expect(progress).toHaveAttribute("aria-valuemax", "3");
          await expect(received.locator("..").getByText("1 of 3", { exact: true })).toBeVisible();
        }
        expect(await onHand(downtown, "MUG-8")).toBe(before + 1);
        await trigger.click();
        await expect(accept).toHaveValue("2");
        await page.keyboard.press("Escape");
      });
    }
  });
}

test("25 retry a failed rejection without receiving the good units twice", async ({ page }) => {
  const fx = loadFixture();
  const before = await onHand(fx.locations.downtown, "MUG-12");
  const created = await engine<{ inventoryTransfer: { id: string } }>("POST", "/inventory/transfers", {
    originLocationId: fx.locations.brooklyn,
    destinationLocationId: fx.locations.downtown,
    lineItems: [{ inventoryItemId: fx.variants.mug12, quantity: 4 }],
  });
  expect(created.status).toBe(201);
  const path = `/inventory/transfers/${created.body.inventoryTransfer.id}`;
  expect((await engine("POST", `${path}/ship`, {})).status).toBe(200);
  await signIn(page, fx.keys.owner);
  await page.goto(path);
  const open = page.getByRole("button", { name: "Receive inventory" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Receive inventory" });
  const accept = dialog.getByLabel(/^Accept Ceramic Mug/);
  const reject = dialog.getByLabel(/^Reject Ceramic Mug/);
  await accept.fill("1");
  await reject.fill("1");
  let refused = false;
  await page.route(`**/api/inv${path}/receive`, async (route) => {
    if (!refused && route.request().postDataJSON().lineItems[0].reason === "REJECTED") {
      refused = true;
      await route.fulfill({ status: 422, json: { error: "Rejection refused" } });
    } else await route.continue();
  });
  const receive = dialog.getByRole("button", { name: "Receive inventory" });
  await receive.click();
  await expect(dialog.getByRole("alert")).toContainText("Rejection refused");
  await expect(dialog.getByRole("cell", { name: "3", exact: true })).toBeVisible();
  await expect(accept).toHaveValue("0");
  await expect(reject).toHaveValue("1");
  await receive.click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.getByText("1 of 4 units received")).toBeVisible();
  expect(await onHand(fx.locations.downtown, "MUG-12")).toBe(before + 1);
  await open.click();
  await expect(accept).toHaveValue("2");
});
