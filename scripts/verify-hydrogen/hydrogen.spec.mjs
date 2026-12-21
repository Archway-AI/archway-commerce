import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { expect, test } from "@playwright/test";

const PROXY_URL = process.env.PROXY_URL ?? "";
const BASE_URL = process.env.HYDROGEN_BASE_URL ?? "http://127.0.0.1:15173";
const CART_STATE_FILE = process.env.CART_STATE_FILE ?? "/tmp/verify-hydrogen-cart-state.json";

const baseOrigin = new URL(BASE_URL).origin;

async function markStep(step) {
  if (!PROXY_URL) return;
  try {
    await fetch(`${PROXY_URL}/__harness/step`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ step }),
    });
  } catch {
    // Proxy step tagging is best-effort so browser assertions still report cleanly.
  }
}

function attachDiagnostics(page) {
  const pageErrors = [];
  const consoleErrors = [];
  const badResponses = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error.message || String(error));
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  page.on("response", (response) => {
    if (response.status() < 400) return;
    try {
      const url = new URL(response.url());
      if (url.origin !== baseOrigin) return;
      badResponses.push(`${response.status()} ${response.request().method()} ${url.pathname}${url.search}`);
    } catch {
      // Ignore non-URL responses.
    }
  });

  return {
    async attachIfFailed(testInfo) {
      if (testInfo.status === testInfo.expectedStatus) return;
      const lines = [];
      if (pageErrors.length > 0) lines.push(`Page errors:\n- ${pageErrors.join("\n- ")}`);
      if (consoleErrors.length > 0) lines.push(`Console errors:\n- ${consoleErrors.join("\n- ")}`);
      if (badResponses.length > 0) lines.push(`Same-origin HTTP >=400:\n- ${badResponses.join("\n- ")}`);
      if (lines.length === 0) return;
      await testInfo.attach("page-diagnostics.txt", {
        body: Buffer.from(lines.join("\n\n"), "utf8"),
        contentType: "text/plain",
      });
    },
  };
}

test("step 1: home", async ({ page }, testInfo) => {
  const diag = attachDiagnostics(page);
  await markStep(testInfo.title);
  try {
    const res = await page.goto("/", { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);
    await expect(page.locator("header").first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /New arrivals/i })).toBeVisible();
    await expect(page.locator('[data-testid="product-card"]').first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /Shop by category/i })).toBeVisible();
    await expect(page.locator('[data-testid="collection-card"]').first()).toBeVisible();
  } finally {
    await diag.attachIfFailed(testInfo);
  }
});

test("step 2: collection", async ({ page }, testInfo) => {
  const diag = attachDiagnostics(page);
  await markStep(testInfo.title);
  try {
    const res = await page.goto("/collections", { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);

    const card = page.locator('[data-testid="collection-card"]').first();
    await expect(card).toBeVisible();
    const innerLink = card.locator('a[href^="/collections/"]').first();
    if ((await innerLink.count()) > 0) {
      await innerLink.click();
    } else {
      await card.click();
    }

    await page.waitForURL(/\/collections\/[^/?#]+/);
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(page.locator('[data-testid="product-grid"]')).toBeVisible();
    await expect(page.locator('[data-testid="product-card"]').first()).toBeVisible();
  } finally {
    await diag.attachIfFailed(testInfo);
  }
});

test("step 3: product", async ({ page }, testInfo) => {
  const diag = attachDiagnostics(page);
  await markStep(testInfo.title);
  try {
    const res = await page.goto("/", { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);

    const productLink = page
      .locator('[data-testid="product-card"] a[href^="/products/"], a[data-testid="product-card"][href^="/products/"]')
      .first();
    await expect(productLink).toBeVisible();
    await productLink.click();

    await page.waitForURL(/\/products\/[^/?#]+/);
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(page.locator('[data-testid="product-gallery"]')).toBeVisible();
    await expect(page.locator("[data-product-price]").first()).toBeVisible();
    await expect(page.locator('[data-testid="add-to-cart"]')).toBeVisible();
  } finally {
    await diag.attachIfFailed(testInfo);
  }
});

test("step 4: add to cart", async ({ page }, testInfo) => {
  const diag = attachDiagnostics(page);
  await markStep(testInfo.title);
  try {
    let foundInStock = false;

    const homeRes = await page.goto("/", { waitUntil: "load" });
    expect(homeRes?.status()).toBe(200);
    await expect(page.locator('[data-testid="cart-trigger"]')).toHaveAttribute("aria-label", /Cart \(\d+ item/);

    const cards = page.locator('[data-testid="product-card"]');
    const count = await cards.count();
    expect(count).toBeGreaterThan(0);

    for (let i = 0; i < count; i++) {
      const card = cards.nth(i);
      const cardText = await card.innerText();
      if (/sold out/i.test(cardText)) continue;
      const link = card.locator('a[href^="/products/"]').first();
      if ((await link.count()) > 0) {
        await link.click();
      } else {
        await card.click();
      }
      await page.waitForURL(/\/products\/[^/?#]+/);
      const btn = page.locator('[data-testid="add-to-cart"]');
      await expect(btn).toBeVisible();
      if ((await btn.isEnabled()) && /add to cart/i.test(await btn.innerText())) {
        foundInStock = true;
        break;
      }
      await page.goto("/", { waitUntil: "load" });
    }

    expect(foundInStock).toBe(true);

    const addToCart = page.locator('[data-testid="add-to-cart"]');
    await expect(addToCart).toBeVisible();
    await expect(addToCart).toBeEnabled();
    await expect(addToCart).toHaveText(/Add to cart/i);

    const cartResponsePromise = page
      .waitForResponse(
        (response) => {
          if (response.request().method() !== "POST") return false;
          try {
            const url = new URL(response.url());
            return (
              url.origin === baseOrigin &&
              (url.pathname.startsWith("/api/cart") || url.pathname === "/cart" || url.pathname === "/cart.data")
            );
          } catch {
            return false;
          }
        },
        { timeout: 20_000 },
      )
      .catch(() => null);

    await addToCart.click();

    const drawer = page.locator('[data-testid="cart-drawer"]');
    await expect(drawer).toBeVisible();

    const firstLine = drawer.locator('[data-testid="cart-line"]').first();
    await expect(firstLine).toBeVisible();

    const cartResponse = await cartResponsePromise;
    if (cartResponse) {
      expect(cartResponse.status()).toBeLessThan(400);
    }

    // Confirm server response replaced the optimistic cart line so visible line controls are enabled.
    const removeButton = firstLine.getByRole("button", { name: /^Remove /i });
    await expect(removeButton).toBeVisible();
    await expect(removeButton).toBeEnabled();
    await expect(drawer.locator('[role="alert"]')).toHaveCount(0);

    mkdirSync(dirname(CART_STATE_FILE), { recursive: true });
    await page.context().storageState({ path: CART_STATE_FILE });
  } finally {
    await diag.attachIfFailed(testInfo);
  }
});

test("step 5: cart page", async ({ browser }, testInfo) => {
  await markStep(testInfo.title);
  const contextOptions = {
    baseURL: BASE_URL,
    ...(existsSync(CART_STATE_FILE) ? { storageState: CART_STATE_FILE } : {}),
  };
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  const diag = attachDiagnostics(page);

  try {
    const res = await page.goto("/cart", { waitUntil: "load" });
    expect(res?.status()).toBe(200);

    const main = page.locator("main");
    const heading = main.locator("h1#cart-page-title");
    await expect(heading).toBeVisible();
    await expect(heading).toContainText(/Cart/i);
    await expect(main.locator('[data-testid="cart-line"]').first()).toBeVisible();
    await expect(main.getByText(/Estimated total/i)).toBeVisible();

    const checkoutLink = main.locator('a:has-text("Checkout")').first();
    await expect(checkoutLink).toBeVisible();
    const href = await checkoutLink.getAttribute("href");
    expect(href && href.trim().length > 0).toBeTruthy();
  } finally {
    await diag.attachIfFailed(testInfo);
    await context.close();
  }
});

test("step 6: search", async ({ page }, testInfo) => {
  const diag = attachDiagnostics(page);
  await markStep(testInfo.title);
  try {
    const res = await page.goto("/", { waitUntil: "load" });
    expect(res?.status()).toBe(200);
    await expect(page.locator('[data-testid="cart-trigger"]')).toHaveAttribute("aria-label", /Cart \(\d+ item/);

    await page.locator('[data-testid="search-trigger"]').click();
    await expect(page.locator('[data-testid="search-drawer"]')).toBeVisible();

    await page.locator("#search-drawer-query").fill("shirt");
    await expect(page.locator('#search-drawer-results a[href^="/products/"]').first()).toBeVisible();

    const searchRes = await page.goto("/search?q=shirt", { waitUntil: "load" });
    expect(searchRes?.status()).toBe(200);
    await expect(page.locator('[data-testid="product-grid"]')).toBeVisible();
    await expect(page.locator('[data-testid="product-card"]').first()).toBeVisible();
  } finally {
    await diag.attachIfFailed(testInfo);
  }
});
