import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ENGINE, loadFixture, signIn, stripePaidOrder } from "./helpers.ts";

const CONTROL = `http://127.0.0.1:${Number(new URL(ENGINE).port) + 100}`;
const CODE_RE = /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/;

async function giftCardOrder(request: APIRequestContext, disable: boolean): Promise<{ id: string; number: number }> {
  const res = await request.post(`${CONTROL}/gift-card-order?disable=${disable}`);
  const json = await res.json();
  expect(res.status(), JSON.stringify(json)).toBe(200);
  return json as { id: string; number: number };
}

/** #35's refund page (/orders/:id/refund): a refund of an amount alone, which needs a reason. */
async function openRefund(page: Page, orderId: string, dollars: string) {
  await page.goto(`/orders/${orderId}/refund`);
  await page.getByRole("textbox", { name: "Reason for refund", exact: true }).fill("Return");
  await page.getByRole("textbox", { name: /^Refund amount/ }).fill(dollars);
}

/** Presses "Refund $<amount>" and confirms it in the dialog. */
async function sendRefund(page: Page, dollars: string) {
  await page.getByRole("button", { name: `Refund $${dollars}` }).click();
  const facts = page.getByRole("dialog").locator("dl");
  await expect(facts).toContainText("Order");
  await expect(facts).toContainText("Notify");
  await expect(facts).toContainText(`$${dollars}`);
  await page.getByRole("dialog").getByRole("button", { name: `Refund $${dollars}` }).click();
}

async function setRefundFault(request: APIRequestContext, value: "none" | "timeout_before" | "rejected") {
  const res = await request.post(`${CONTROL}/refund-fault?value=${value}`);
  expect(res.status()).toBe(200);
}

test.describe("replacement gift card code reaches a person across refund dialog and approvals Finish (REFUNDUI1)", () => {
  test("admin refund dialog shows the replacement gift card code once with a copy button and one-time warning", async ({ page }) => {
    const fx = loadFixture();
    const order = await giftCardOrder(page.request, true);
    await signIn(page, fx.keys.owner);

    // Order total is $22.50 ($12.00 disabled gift card + $10.50 Stripe). Refunding $20.00 puts $10.50 to Stripe and $9.50 to a replacement card.
    await openRefund(page, order.id, "20.00");
    await sendRefund(page, "20.00");

    const codeEl = page.getByTestId("replacement-gift-card-code");
    await expect(codeEl).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(codeEl).toBeVisible();
    const shownCode = (await codeEl.textContent())?.trim() ?? "";
    expect(shownCode).toMatch(CODE_RE);
    await expect(page.getByText("It will not be shown again.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy code to clipboard" })).toBeVisible();

    await page.getByRole("button", { name: "I have copied it" }).click();
    await expect(codeEl).not.toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}$`));

    // Opening the refund page again never shows the one-time code again.
    await page.goto(`/orders/${order.id}/refund`);
    await expect(page.getByRole("heading", { name: `Refund order ${order.number}`, exact: true })).toBeVisible();
    await expect(page.getByTestId("replacement-gift-card-code")).toHaveCount(0);
  });

  test("second person finishes an outcome_unknown refund via Approvals Finish when Stripe rejects the retry and sees the code once", async ({ page }) => {
    const fx = loadFixture();
    const order = await giftCardOrder(page.request, true);

    let requestId = "";
    try {
      await setRefundFault(page.request, "timeout_before");
      const first = await page.request.post(`${ENGINE}/admin/v1/orgs/${fx.orgId}/orders/${order.id}/refunds`, {
        headers: { authorization: `Bearer ${fx.keys.owner}`, "idempotency-key": `refundui1-e2e-${Date.now()}` },
        data: { amountMinor: 2000, reason: "Return" },
      });
      expect(first.status()).toBe(502);
      requestId = first.headers()["x-governance-request"] ?? "";
      expect(requestId).toBeTruthy();

      await setRefundFault(page.request, "rejected");

      // Second person (Sam Staff) opens the approval and finishes it.
      await signIn(page, fx.keys.staff);
      await page.goto(`/approvals/${requestId}`);

      const finishBtn = page.getByTestId("finish-approval");
      await expect(finishBtn).toBeVisible();
      await expect(finishBtn).toBeEnabled();
      await finishBtn.click();

      const codeEl = page.getByTestId("replacement-gift-card-code");
      await expect(codeEl).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(codeEl).toBeVisible();
      const shownCode = (await codeEl.textContent())?.trim() ?? "";
      expect(shownCode).toMatch(CODE_RE);
      await expect(page.getByText("It will not be shown again.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Copy code to clipboard" })).toBeVisible();
      await expect(page.getByText(/Stripe rejected its share/i).first()).toBeVisible();

      // Reloading the approval page shows failed status and never shows the code again.
      await page.reload();
      await expect(page.getByTestId("replacement-gift-card-code")).toHaveCount(0);
      await expect(page.getByText(shownCode)).toHaveCount(0);
    } finally {
      await setRefundFault(page.request, "none");
    }
  });

  test("control: refunds to a Stripe card and to a live gift card stay unchanged with no replacement code", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    // With no code to show, #35's refund page goes straight back to the order.
    const cardOrder = await stripePaidOrder(page.request, fx);
    await openRefund(page, cardOrder.id, "5.00");
    await sendRefund(page, "5.00");
    await expect(page).toHaveURL(new RegExp(`/orders/${cardOrder.id}$`));
    await expect(page.getByTestId("replacement-gift-card-code")).toHaveCount(0);

    const liveOrder = await giftCardOrder(page.request, false);
    await openRefund(page, liveOrder.id, "20.00");
    await sendRefund(page, "20.00");
    await expect(page).toHaveURL(new RegExp(`/orders/${liveOrder.id}$`));
    await expect(page.getByTestId("replacement-gift-card-code")).toHaveCount(0);
  });
});

test("a refund Stripe refuses (409) still shows the replacement gift card code it funded, once", async ({ page }) => {
  const fx = loadFixture();
  const order = await giftCardOrder(page.request, true);
  await signIn(page, fx.keys.owner);
  try {
    await setRefundFault(page.request, "rejected");
    await openRefund(page, order.id, "20.00");
    await sendRefund(page, "20.00");
    const code = page.getByTestId("replacement-gift-card-code");
    await expect(code).toBeVisible();
    expect(CODE_RE.test((await code.textContent())?.trim() ?? "")).toBe(true);
    await expect(page.getByText("It will not be shown again.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy code to clipboard" })).toBeVisible();
    await expect(page.getByText(/Stripe rejected its share/i).first()).toBeVisible();
    await page.getByRole("button", { name: "I have copied it" }).click();
    await expect(code).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("heading", { name: `Refund order ${order.number}`, exact: true })).toBeVisible();
    await expect(code).toHaveCount(0);
  } finally {
    await setRefundFault(page.request, "none");
  }
});

test("a refund response arriving after Escape stays available until acknowledged", async ({ page }) => {
  const fx = loadFixture();
  const order = await giftCardOrder(page.request, true);
  await signIn(page, fx.keys.owner);
  await openRefund(page, order.id, "20.00");

  let onHeld!: () => void;
  let onRelease!: () => void;
  const held = new Promise<void>((resolve) => { onHeld = resolve; });
  const release = new Promise<void>((resolve) => { onRelease = resolve; });
  const path = `**/api/admin/orders/${order.id}/refunds`;
  await page.route(path, async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    onHeld();
    await release;
    await route.fulfill({ response });
  });

  await sendRefund(page, "20.00");
  await held;
  const delivered = page.waitForResponse((res) => res.url().endsWith(`/orders/${order.id}/refunds`));
  try {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
  } finally {
    onRelease();
  }
  await (await delivered).finished();
  // #35's refund page opens the code dialog itself when the answer lands.
  const code = page.getByTestId("replacement-gift-card-code");
  await expect(code).toBeVisible();
  await page.evaluate(() => { location.hash = ""; });
  await page.keyboard.press("Escape");
  await expect(code).toBeVisible();

  const prompt = page.waitForEvent("dialog");
  await page.evaluate(() => { setTimeout(() => location.reload(), 0); });
  const dialog = await prompt;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await expect(code).toBeVisible();
  await page.getByRole("button", { name: "I have copied it" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.getByRole("link", { name: "View replacement gift card code" })).toHaveCount(0);
  await page.goto(`/orders/${order.id}/refund`);
  await expect(page.getByRole("heading", { name: `Refund order ${order.number}`, exact: true })).toBeVisible();
  await expect(code).toHaveCount(0);
});

test("replaying a lost answer links the owner to reissue the funded card's code", async ({ page }) => {
  const fx = loadFixture();
  const order = await giftCardOrder(page.request, true);
  await signIn(page, fx.keys.owner);
  await openRefund(page, order.id, "20.00");
  await page.route(`**/api/admin/orders/${order.id}/refunds`, async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    await route.abort();
  }, { times: 1 });
  await sendRefund(page, "20.00");
  await expect(page.getByTestId("outcome-unknown")).toBeVisible();
  await sendRefund(page, "20.00");
  const recovery = page.getByRole("link", { name: "Open gift card" });
  await expect(recovery).toBeVisible();
  await recovery.click();
  await page.getByRole("button", { name: "Reissue code" }).click();
  const confirmation = page.getByRole("dialog", { name: "Replace the gift card code?" });
  await expect(confirmation).toContainText("already reserved funds");
  await expect(confirmation.getByText("Remaining balance", { exact: true })).toBeVisible();
  await confirmation.getByRole("button", { name: "Reissue code" }).click();
  const code = page.getByTestId("reissued-gift-card-code");
  await expect(code).toBeVisible();
  expect(CODE_RE.test((await code.textContent()) ?? "")).toBe(true);
  await page.getByRole("button", { name: "I have copied it" }).click();
  await expect(code).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Reissue code" })).toBeVisible();
  await expect(code).toHaveCount(0);
  const cardUrl = page.url();
  await signIn(page, fx.keys.staff);
  await page.goto(cardUrl);
  await expect(page.getByRole("heading", { name: /Gift card ending/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reissue code" })).toHaveCount(0);
});

test("the requesting owner can finish an approved reissue from another browser", async ({ page }) => {
  const fx = loadFixture();
  const order = await giftCardOrder(page.request, true);
  const api = `${ENGINE}/admin/v1/orgs/${fx.orgId}`;
  const owner = { authorization: `Bearer ${fx.keys.owner}` };
  const refund = await page.request.post(`${api}/orders/${order.id}/refunds`, {
    headers: { ...owner, "idempotency-key": `refund-${order.id}` }, data: { amountMinor: 2000, reason: "Return" },
  });
  expect(refund.status()).toBe(201);
  const { allocation } = await refund.json();
  const id = allocation.find((leg: { tender: string }) => leg.tender === "replacement_gift_card").giftCardId;
  const card = await page.request.get(`${api}/gift-cards/${id}`, { headers: owner });
  const held = await page.request.post(`${api}/gift-cards/${id}/reissue-code`, {
    headers: { ...owner, "idempotency-key": `reissue-${id}`, "x-archway-approval": "required" },
    data: { expectedVersion: (await card.json()).giftCard.version },
  });
  expect(held.status()).toBe(202);
  const { requestId } = await held.json();
  const approved = await page.request.post(`${api}/approvals/${requestId}/approve`, {
    headers: { authorization: `Bearer ${fx.keys.staff}` }, data: {},
  });
  expect(approved.status()).toBe(200);
  expect((await approved.json()).result === undefined).toBe(true);

  await signIn(page, fx.keys.owner);
  await page.goto(`/approvals/${requestId}`);
  await page.getByRole("link", { name: "Finish on the gift card and copy the new code" }).click();
  await page.getByRole("button", { name: "Finish code reissue" }).click();
  await page.getByRole("dialog", { name: "Replace the gift card code?" }).getByRole("button", { name: "Finish code reissue", exact: true }).click();
  await expect(page.getByTestId("reissued-gift-card-code")).toBeVisible();
  await page.getByRole("button", { name: "I have copied it" }).click();
  await expect(page.getByTestId("reissued-gift-card-code")).toHaveCount(0);
});

test("a return refund shows the replacement gift card code once with a copy button and one-time warning", async ({ page }) => {
  const fx = loadFixture();
  const order = await giftCardOrder(page.request, true);
  const api = `${ENGINE}/admin/v1/orgs/${fx.orgId}`;
  const owner = { authorization: `Bearer ${fx.keys.owner}` };
  const call = async (path: string, data: unknown) => {
    const res = await page.request.post(`${api}${path}`, { headers: { ...owner, "idempotency-key": `${path}-${Date.now()}` }, data });
    const json = await res.json();
    expect(res.status(), JSON.stringify(json)).toBeLessThan(300);
    return json;
  };
  const detail = await (await page.request.get(`${api}/orders/${order.id}`, { headers: owner })).json();
  const requested = await call(`/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: detail.lines[0].id, quantity: 1, returnReason: "OTHER" }] });
  const returnId = requested.return.id as string;
  const approved = await call(`/returns/${returnId}/approve`, {});
  await call(`/returns/${returnId}/receive`, { expectedVersion: approved.return.version, returnLineItems: [{ returnLineItemId: requested.return.returnLineItems[0].id, quantity: 1 }] });

  await signIn(page, fx.keys.owner);
  await page.goto(`/returns/${returnId}`);
  await page.getByRole("button", { name: /^Refund \$/ }).click();
  await page.getByRole("dialog", { name: "Refund customer?" }).getByRole("button", { name: "Refund $22.50", exact: true }).click();
  const code = page.getByTestId("replacement-gift-card-code");
  await expect(code).toBeVisible();
  expect(CODE_RE.test((await code.textContent())?.trim() ?? "")).toBe(true);
  await expect(page.getByText("It will not be shown again.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy code to clipboard" })).toBeVisible();
  await page.getByRole("button", { name: "I have copied it" }).click();
  await expect(code).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: /^Refund \$/ })).toHaveCount(0);
  await expect(code).toHaveCount(0);
});
