import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, type APIRequestContext, type Page, type Route } from "@playwright/test";

export type Fixture = {
  orgId: string;
  storefrontToken: string;
  keys: { owner: string; staff: string; agent: string };
  plainOrder: { id: string; number: number };
  subOrder: { id: string; number: number };
  customerId: string;
  productId: string;
  variantAId: string;
  variantBId: string;
  articles: { edit: string; keep: string; remove: string };
  returnId: string;
  /** The Stripe ids FakeFinance and the dispute webhook were seeded with (scripts/e2e-engine.mjs). */
  finance: { paidPayoutStripeId: string; nextPayoutStripeId: string; disputeStripeId: string };
};

const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-aux3-e2e-fixture.json";
export const SHOTS_DIR = process.env.E2E_SHOTS_DIR ?? path.resolve(process.cwd(), "test-results/shots");

export const loadFixture = (): Fixture => JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as Fixture;

export async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff sign-in key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
}

/** The shared menu: the left column from 768 px, the title's own menu on a phone. */
export const onPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;
export const menuColumn = (page: Page) => page.getByRole("navigation", { name: "Commerce", exact: true });
export async function openSettings(page: Page) {
  if (onPhone(page)) {
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await page.getByRole("link", { name: "Store settings", exact: true }).click();
  } else await menuColumn(page).getByRole("link", { name: "Store settings", exact: true }).click();
}

/** A screenshot at 1440 and at 390 px wide of one URL, into the shots folder. */
export async function shoot(page: Page, name: string, url: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(url, { waitUntil: "networkidle" });
    const badge = page.getByRole("button", { name: "Collapse issues badge" });
    if (await badge.isVisible().catch(() => false)) await badge.click().catch(() => {});
    await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-${width}.png`), fullPage: false });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

// What the order specs share: calls through the admin's own proxy, calls straight to the engine, and orders and drafts a test makes for itself.
export const idOf = (json: unknown, ...keys: string[]): string => {
  let v = json as Record<string, unknown> | string | undefined;
  for (const k of keys) v = (v as Record<string, unknown> | undefined)?.[k] as typeof v;
  if (typeof v !== "string") throw new Error(`no ${keys.join(".")} in ${JSON.stringify(json).slice(0, 300)}`);
  return v;
};
/** A call through the admin app's own proxy, as the browser makes it. */
export async function proxy(request: APIRequestContext, method: "get" | "post", path: string, data?: unknown) {
  const res = await request[method](`/api/admin${path}`, { data, headers: { origin: process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3751", "idempotency-key": `loopfix-${Math.random().toString(36).slice(2)}` } });
  return { status: res.status(), json: await res.json().catch(() => null) };
}

export const ENGINE = process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4751";

export async function engine(request: APIRequestContext, key: string, orgId: string, method: "get" | "post" | "patch", path: string, data?: unknown) {
  const res = await request[method](`${ENGINE}/admin/v1/orgs/${orgId}${path}`, {
    data, headers: { authorization: `Bearer ${key}`, "idempotency-key": `loopfix-${Math.random().toString(36).slice(2)}` },
  });
  return { status: res.status(), json: await res.json().catch(() => null) };
}

/** Stock for a test's own units at the shop's default location, so a repeated run never sells out the seed's few. */
export async function addStock(request: APIRequestContext, fx: Fixture) {
  const places = await engine(request, fx.keys.owner, fx.orgId, "get", "/locations");
  const warehouse = (places.json?.locations as { id: string; name: string }[] | undefined)?.find((l) => l.name === "Warehouse");
  expect(warehouse, JSON.stringify(places.json).slice(0, 200)).toBeTruthy();
  const res = await engine(request, fx.keys.owner, fx.orgId, "post", "/inventory/adjustments", { name: "available", reason: "correction", changes: [fx.variantAId, fx.variantBId].map((inventoryItemId) => ({ inventoryItemId, locationId: warehouse!.id, delta: 10 })) });
  expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
}

/** A paid order of its own (a draft completed as paid by hand), so a test never spends another test's units. */
export async function freshPaidOrder(request: APIRequestContext, fx: Fixture, quantity = 2, variant: "A" | "B" = "A"): Promise<{ id: string; number: number }> {
  await addStock(request, fx);
  const tag = Math.random().toString(36).slice(2, 8);
  const made = await engine(request, fx.keys.owner, fx.orgId, "post", "/draft-orders", { email: `loopfix.${tag}@example.com`, lineItems: [{ variantId: variant === "A" ? fx.variantAId : fx.variantBId, quantity }], shippingLine: { title: "Flat rate", price: "5.00" } });
  expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
  const done = await engine(request, fx.keys.owner, fx.orgId, "post", `/draft-orders/${idOf(made.json, "draftOrder", "id")}/complete`, { expectedVersion: made.json.draftOrder.version, paymentPending: true });
  expect(done.status, JSON.stringify(done.json)).toBeLessThan(300);
  const order = { id: idOf(done.json, "order", "id"), number: done.json.order.number as number };
  const paid = await engine(request, fx.keys.owner, fx.orgId, "post", `/orders/${order.id}/mark-as-paid`, {});
  expect(paid.status, JSON.stringify(paid.json)).toBeLessThan(300);
  return order;
}

/** A draft with a customer, made through the admin's proxy as the browser makes it. */
export async function freshDraft(page: Page, fx: Fixture) {
  await addStock(page.request, fx);
  const tag = Math.random().toString(36).slice(2, 8);
  const made = await proxy(page.request, "post", "/draft-orders", { email: `draft.${tag}@example.com`, lineItems: [{ variantId: fx.variantBId, quantity: 1 }], shippingLine: { title: "Flat rate", price: "5.00" } });
  expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
  return { id: idOf(made.json, "draftOrder", "id"), name: idOf(made.json, "draftOrder", "name") };
}

// The e2e engine's test control (scripts/e2e-engine.mjs): loopback, on the engine port + 100.
const CONTROL = `http://127.0.0.1:${Number(new URL(ENGINE).port) + 100}`;

/** A new order paid through Stripe, so a test refunds an order of its own and never spends another test's refund room. */
export async function stripePaidOrder(request: APIRequestContext, fx: Fixture): Promise<{ id: string; number: number }> {
  await addStock(request, fx);
  const res = await request.post(`${CONTROL}/paid-order`);
  const json = await res.json();
  expect(res.status(), JSON.stringify(json)).toBe(200);
  return json as { id: string; number: number };
}

/** What Stripe says about the refunds made from now on. `pending`: Stripe has taken the refund but not settled it. Always set it back to `succeeded`. */
export async function setRefundStatus(request: APIRequestContext, value: "pending" | "succeeded") {
  const res = await request.post(`${CONTROL}/refund-status?value=${value}`);
  expect(res.status()).toBe(200);
}

/**
 * Holds back the page's refresh. A save ends with router.refresh(), a request for the page's data (the RSC payload); how soon it lands depends on the
 * build (it is slower under `next dev` than under `next start`), so a test that only waits for it passes or fails by timing. This holds every such request
 * for `pathname` before it reaches the server until `release()`, so the window "Saved is on screen, the refresh has not landed" is open for as long as the
 * test needs on any build, and the page's data is read only when it is released. `released()` resolves when a held request has landed in the browser.
 */
export async function holdRefresh(page: Page, pathname: string) {
  const held: Route[] = [];
  let open = true;
  await page.route((url) => url.pathname === pathname, async (route) => {
    const req = route.request();
    if (!open || req.headers()["rsc"] !== "1" || req.headers()["next-router-prefetch"]) return route.continue();
    held.push(route);
  });
  return {
    heldCount: () => held.length,
    async release() {
      open = false;
      // Playwright 1.64 with Chrome 156 (headless shell 1248) never resolves `finished()`, so the wait for the body is bounded: the response
      // itself is what proves the held request has reached the browser.
      const bounded = (done: Promise<unknown> | undefined) => Promise.race([done, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      const landed = Promise.all(held.map((route) => route.request().response().then((r) => bounded(r?.finished()))));
      for (const route of held.splice(0)) await route.continue();
      await landed;
    },
  };
}
export const conflict = (page: Page) => page.getByRole("alert").filter({ hasText: "This page changed since you opened it" });
/** Two animation frames: React has applied what just landed. */
export const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

export async function openDisclosure(scope: Page | import("@playwright/test").Locator, name: string) {
  const summary = scope.locator("summary").getByText(name, { exact: true });
  const fold = summary.locator("xpath=ancestor::details[1]");
  if (!(await fold.evaluate(node => (node as HTMLDetailsElement).open))) await summary.click();
  await expect(fold).toHaveJSProperty("open", true);
}

export async function taxService(page: Page) {
  await page.getByRole("button", { name: /^(Stripe Tax|None)$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Tax service" });
  const stripe = dialog.getByRole("radio", { name: /Stripe Tax/ });
  const none = dialog.getByRole("radio", { name: /None/ });
  return {
    stripe, none,
    async save(enabled: boolean) {
      const option = enabled ? stripe : none;
      await option.check();
      await expect(option).toBeChecked();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog).toBeHidden();
    },
    async cancel() {
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
    },
  };
}

export async function customerTool(page: Page, name: string) {
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

export async function chooseOption(page: Page, field: import("@playwright/test").Locator, label: string) {
  await field.click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await expect(field).toHaveText(label);
}

export async function openCurrencyFormats(page: Page) {
  await page.getByRole("link", { name: "Currency formatting", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Currency formatting" });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function cancelCurrencyFormats(page: Page) {
  await page.getByRole("dialog", { name: "Currency formatting" }).getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("dialog", { name: "Leave without saving?" }).getByRole("button", { name: "Leave", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Currency formatting" })).toHaveCount(0);
}

export const settingsLinks = [
  "General", "People and access", "Plan and billing", "Domains", "Languages",
  "Payments", "Checkout", "Customer accounts", "Shipping and locations", "Taxes", "Returns and policies",
  "Notifications", "Customer privacy", "Custom fields", "Search",
  "Apps and services", "Events and pixels", "Import from Shopify",
];
export const moreSettingsLinks = [
  "Billing", "Payouts", "Partner billing", "Locations", "Bulk operations", "Sales channels", "Policies",
  "Media", "Shipping providers", "Email delivery", "Payment provider credentials", "Hosting and URLs",
  "Server-side events", "Agentic commerce", "Outside tools", "Data and imports", "Approvals", "Storefront filters",
];
