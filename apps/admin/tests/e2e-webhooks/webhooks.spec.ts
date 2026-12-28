import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

// Settings > Notifications > Webhooks against the real engine (run.sh): create a webhook, send a test notification to a local receiver, see a real
// delivery in the log, retry it, edit and delete the webhook, check what staff see, and take the 1440 and 390 screenshots.

type Fixture = { orgId: string; engineUrl: string; cronSecret: string; keys: { owner: string; staff: string; agent: string } };
const fixture = JSON.parse(readFileSync(process.env.E2E_WHK_FIXTURE ?? "/tmp/commerce-whk-e2e-fixture.json", "utf8")) as Fixture;
const SHOTS_DIR = process.env.E2E_SHOTS_DIR ?? path.resolve(import.meta.dirname, "../../shots");
const RECEIVER_PORT = Number(process.env.RECEIVER_PORT ?? 4789);
const RECEIVER_URL = `http://127.0.0.1:${RECEIVER_PORT}/hooks/orders-sync`;
const LIST = "/settings/notifications/webhooks";

/** Picks an event in the dialog's searchable Event combobox: type the topic, then Enter. */
async function chooseEvent(dialog: Locator, topic: string) {
  const input = dialog.getByRole("combobox", { name: "Event" });
  await input.click();
  await input.fill(topic);
  await input.press("Enter");
  await expect(input).toHaveValue(({ "orders/paid": "Order paid", "customers/create": "Customer created", "pages/create": "Pages create" } as Record<string, string>)[topic] ?? topic);
}

type Received = { headers: IncomingHttpHeaders; body: string };
const received: Received[] = [];
let answer = 200;
let receiver: Server;

test.beforeAll(async () => {
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(answer, { "content-type": "text/plain" }).end(answer === 200 ? "ok" : "receiver says no");
    });
  });
  await new Promise<void>((resolve) => receiver.listen(RECEIVER_PORT, "127.0.0.1", resolve));
});
test.afterAll(async () => {
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff sign-in key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
}

/** The cron route that fans the outbox out to subscriptions and sends what is due. */
async function runDelivery() {
  const res = await fetch(`${fixture.engineUrl}/internal/webhooks/deliver`, { method: "POST", headers: { authorization: `Bearer ${fixture.cronSecret}` } });
  expect(res.status).toBe(200);
  return (await res.json()) as { delivered: number; failed: number };
}

/** A real change in the shop (a new page), which queues pages/create. */
async function createPage(title: string) {
  const res = await fetch(`${fixture.engineUrl}/admin/v1/orgs/${fixture.orgId}/pages`, {
    method: "POST",
    headers: { authorization: `Bearer ${fixture.keys.owner}`, "content-type": "application/json" },
    body: JSON.stringify({ title, handle: title.toLowerCase().replace(/\W+/g, "-"), bodyHtml: "<p>Hello</p>" }),
  });
  expect(res.status).toBe(201);
}

/** No ids, gids, uuids, action codes or route names in what a merchant can read. */
async function expectNoInternals(page: Page) {
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).not.toMatch(/gid:\/\/|WebhookSubscription|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\bcm\.[a-z_]+\.[a-z_]+|\/admin\/v1|callbackUrl|userErrors/);
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({ page: document.documentElement.scrollWidth - window.innerWidth, body: document.body.scrollWidth - window.innerWidth }));
  expect(overflow.page).toBeLessThanOrEqual(0);
  expect(overflow.body).toBeLessThanOrEqual(0);
}

async function shoot(page: Page, name: string, width: number, height: number, fullPage = true, before?: () => Promise<void>) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.setViewportSize({ width, height });
  await before?.();
  await page.waitForTimeout(250);
  if (width <= 400) await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-${width}.png`), fullPage });
}

test.describe.configure({ mode: "serial" });

test.describe("Settings > Notifications > Webhooks", () => {
  test("an owner creates a webhook, tests it, sees a delivery, retries it, edits it and deletes it", async ({ page }) => {
    await signIn(page, fixture.keys.owner);
    await page.setViewportSize({ width: 1440, height: 900 });

    // The page: header, create button, signing line, empty list.
    await page.goto(LIST);
    await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add destination" }).first()).toBeVisible();
    await expect(page.getByText("No webhooks yet")).toBeVisible();
    await expect(page.getByText("XML is not supported")).toBeVisible();
    await expect(page.getByText("2026-10").first()).toBeVisible();
    await expectNoInternals(page);

    // The signing secret stays hidden until Reveal, then reads as the shop's secret.
    const secretValue = page.getByTestId("signing-secret-value");
    await page.getByRole("button", { name: "For developers" }).click();
    await expect(page.getByText("Webhook signing secret")).toBeVisible();
    await expect(secretValue).not.toContainText(/whsec_[A-Za-z0-9_-]{10}/);
    await page.getByRole("button", { name: "Reveal" }).click();
    await expect(secretValue).toContainText(/^whsec_[A-Za-z0-9_-]{20,}$/);
    const secret = (await secretValue.textContent())!.trim();
    await expect(page.getByRole("button", { name: "Copy to clipboard" })).toBeVisible();
    await page.getByRole("button", { name: "Hide" }).click();
    await expect(secretValue).not.toContainText(secret);
    await page.getByRole("button", { name: "Done" }).click();

    // Create webhook: the form checks what a person can fix, then the engine's answer shows as a notice.
    await page.getByRole("button", { name: "Add destination" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New event destination" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Format")).toHaveText("JSON");
    await expect(dialog.getByText("XML is not supported")).toBeVisible();
    await dialog.getByRole("button", { name: "More", exact: true }).click();
    await expect(dialog.getByLabel("Webhook API version")).toBeDisabled();
    await expect(dialog.getByLabel("Webhook API version")).toHaveText("2026-10");
    // Blank required fields keep Create disabled; an event alone does not enable it, the URL does.
    const submit = dialog.getByRole("button", { name: "Save" });
    await expect(submit).toBeDisabled();

    await chooseEvent(dialog, "pages/create");
    await expect(dialog.getByRole("combobox", { name: "Event" })).toHaveValue("Pages create");
    await expect(submit).toBeDisabled();
    await dialog.getByLabel("Destination address").fill("not a url");
    await expect(submit).toBeDisabled();
    await expect(dialog.getByText("Enter a public HTTPS address.")).toBeVisible();

    await dialog.getByLabel("Destination address").fill(RECEIVER_URL);

    await dialog.getByLabel("Name (optional)").fill("Orders sync");
    await shoot(page, "webhooks-create", 1440, 900, false);
    await shoot(page, "webhooks-create", 390, 844, false, () => dialog.getByRole("button", { name: "Save" }).scrollIntoViewIfNeeded());
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Webhook created.")).toBeVisible();
    await expect(dialog).toBeHidden();

    // A second webhook, so the list reads as a list.
    await page.getByRole("button", { name: "Add destination" }).first().click();
    await chooseEvent(page.getByRole("dialog"), "orders/paid");
    await page.getByRole("dialog").getByLabel("Destination address").fill("http://127.0.0.1:4789/hooks/orders-paid");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();

    const row = page.getByRole("row").filter({ hasText: "Pages create" });
    await expect(row).toBeVisible();
    await expect(row).toContainText("Orders sync");
    await expect(row).toContainText("JSON");
    await expect(row).toContainText(RECEIVER_URL);
    // The API version is in the section's description, not a column of the list.
    await expect(page.getByText(/webhook API version 2026-10/)).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "JSON" })).toHaveCount(2);
    await expectNoInternals(page);

    // The same event to the same URL twice is refused in plain words.
    await page.getByRole("button", { name: "Add destination" }).first().click();
    await chooseEvent(page.getByRole("dialog"), "pages/create");
    await page.getByRole("dialog").getByLabel("Destination address").fill(RECEIVER_URL);
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("This store already sends that event to that URL.");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

    // The list at both widths.
    await shoot(page, "webhooks-list", 1440, 900);
    await shoot(page, "webhooks-list", 390, 844);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Check the test notification signature against the shop's signing secret.
    await page.getByRole("button", { name: "For developers" }).click();
    await page.getByRole("button", { name: "Reveal" }).click();
    await expect(secretValue).toContainText(secret);
    await page.getByRole("button", { name: "Done" }).click();
    received.length = 0;
    await row.getByRole("button", { name: "More actions for pages/create webhook" }).click();
    await page.getByRole("menuitem", { name: "Send test notification" }).click();
    await expect(page.getByText(`Test notification sent to ${RECEIVER_URL}. Your URL answered 200.`)).toBeVisible();
    expect(received).toHaveLength(1);
    const test1 = received[0]!;
    expect(test1.headers["x-shopify-topic"]).toBe("pages/create");
    expect(test1.headers["x-shopify-api-version"]).toBe("2026-10");
    expect(test1.headers["x-shopify-hmac-sha256"]).toBe(createHmac("sha256", secret).update(test1.body).digest("base64"));

    // A receiver that refuses: the notice says what the URL answered.
    answer = 500;
    await row.getByRole("button", { name: "More actions for pages/create webhook" }).click();
    await page.getByRole("menuitem", { name: "Send test notification" }).click();
    await expect(page.getByText(/reached your URL, but it answered 500/)).toBeVisible();

    // Real events: one answered 500, one answered 200.
    received.length = 0;
    await createPage("Shipping times");
    expect((await runDelivery()).failed).toBe(1);
    answer = 200;
    await createPage("Returns policy");
    expect((await runDelivery()).delivered).toBe(1);
    expect(received.map((r) => r.headers["x-shopify-topic"])).toEqual(["pages/create", "pages/create"]);

    // The detail view and its delivery log.
    await row.getByRole("link", { name: "Pages create" }).click();
    await expect(page.getByRole("heading", { name: "pages/create" })).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/notifications\/webhooks\?subscription=\d+$/);
    const log = page.getByRole("table", { name: "Delivery log" });
    await expect(log.getByRole("row")).toHaveCount(3); // the header and two deliveries
    const retrying = log.getByRole("row").filter({ hasText: "Retrying" });
    const delivered = log.getByRole("row").filter({ hasText: "Delivered" });
    await expect(retrying).toContainText("500");
    await expect(retrying).toContainText("Your URL answered 500.");
    await expect(retrying).toContainText("1"); // attempts
    await expect(delivered).toContainText("200");
    await expectNoInternals(page);
    await shoot(page, "webhooks-delivery-log", 1440, 900);
    await shoot(page, "webhooks-delivery-log", 390, 844);
    await page.setViewportSize({ width: 1440, height: 900 });

    await retrying.getByRole("button", { name: /^View delivery/ }).first().click();
    const panel = page.getByRole("dialog", { name: "Delivery log" });
    await expect(panel.getByRole("button", { name: "Try again" })).toBeVisible();
    await panel.press("Escape");
    await expect(panel).toBeHidden();

    // Retry: queued at once, sent on the next run, then delivered.
    received.length = 0;
    await retrying.getByRole("button", { name: /^Try again · pages\/create/ }).click();
    await expect(page.getByText("The delivery is queued. We will send it again shortly.")).toBeVisible();
    await expect(log.getByRole("row").filter({ hasText: "Queued" })).toBeVisible();
    expect((await runDelivery()).delivered).toBe(1);
    expect(received).toHaveLength(1);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(log.getByRole("row").filter({ hasText: "Delivered" })).toHaveCount(2);
    await expect(log.getByRole("row").filter({ hasText: "Retrying" })).toHaveCount(0);

    // Send test notification from the detail view too.
    await page.getByRole("button", { name: "Send test notification" }).click();
    await expect(page.getByText(/Your URL answered 200/)).toBeVisible();

    // Edit: URL, fields, filter and name. A filter the engine refuses comes back in plain words.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Edit webhook" });
    await expect(edit.getByLabel("Event")).toHaveValue("Pages create");
    await expect(edit.getByLabel("Event")).toHaveAttribute("readonly", "");
    await expect(edit.getByLabel("Name (optional)")).toHaveValue("Orders sync");
    await edit.getByLabel("Filter (optional)").fill("(title:Returns");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("alert")).toContainText("parenthesis");
    await edit.getByLabel("Filter (optional)").fill("");
    await edit.getByLabel("Name (optional)").fill("Pages to the helpdesk");
    await edit.getByLabel("Fields to include (optional)").fill("id, title");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Webhook saved.")).toBeVisible();
    await expect(page.getByText("Pages to the helpdesk")).toBeVisible();
    await expect(page.getByText("id, title")).toBeVisible();

    // Delete, with a confirm.
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const confirm = page.getByRole("alertdialog", { name: "Delete this webhook?" });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete webhook" }).click();
    await expect(page).toHaveURL(/\/settings\/notifications\/webhooks$/);
    await expect(page.getByRole("row").filter({ hasText: "Pages create" })).toHaveCount(0);
    await expect(page.getByRole("row").filter({ hasText: "JSON" })).toHaveCount(1);

    // Delete from the list, the last one: the empty state comes back.
    await page.getByRole("button", { name: "More actions for orders/paid webhook" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete webhook" }).click();
    await expect(page.getByText("No webhooks yet")).toBeVisible();
  });

  test("an unknown webhook and a bad address show the not-found page", async ({ page }) => {
    await signIn(page, fixture.keys.owner);
    // The page streams, so the status is already 200 when the engine says no; the page says it.
    await page.goto(`${LIST}?subscription=99999`);
    await expect(page.getByText("This page could not be found.")).toBeVisible();
    await page.goto(`${LIST}?subscription=abc`);
    await expect(page.getByText("This page could not be found.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  });

  test("staff can read the webhooks and cannot change them", async ({ page }) => {
    // Something for staff to read.
    await signIn(page, fixture.keys.owner);
    await page.goto(LIST);
    await page.getByRole("button", { name: "Add destination" }).first().click();
    await chooseEvent(page.getByRole("dialog"), "customers/create");
    await page.getByRole("dialog").getByLabel("Destination address").fill(RECEIVER_URL);
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();

    await signIn(page, fixture.keys.staff);
    await page.goto(LIST);
    await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();
    await expect(page.getByText("You can view the webhooks in this store.")).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "Customer created" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add destination" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Send test notification/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Edit/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Delete/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reveal" })).toHaveCount(0);
    await page.getByRole("button", { name: "For developers" }).click();
    await expect(page.getByText("Only the owner can reveal this value.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Reveal" })).toBeDisabled();
    await page.getByRole("button", { name: "Done" }).click();
    await expectNoInternals(page);

    await page.getByRole("link", { name: "View" }).click();
    await expect(page.getByRole("heading", { name: "customers/create" })).toBeVisible();
    await expect(page.getByText("You can view this webhook.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Try again/ })).toHaveCount(0);
    await expect(page.getByText("Nothing sent yet")).toBeVisible();
  });

  test("an agent key cannot view the webhooks screen", async ({ page }) => {
    await signIn(page, fixture.keys.agent);
    await page.goto(LIST);
    await expect(page.getByText("Agent credentials cannot view webhooks.")).toBeVisible();
  });
});
