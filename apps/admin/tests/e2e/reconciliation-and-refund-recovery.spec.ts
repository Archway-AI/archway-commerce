import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { engine, loadFixture, signIn, stripePaidOrder } from "./helpers.ts";

type ReconciliationQueueItem = {
  operationId: string;
  provider: "paypal" | "braintree" | "stripe" | "adyen" | "nmi" | "authorizenet";
  kind: "confirm" | "capture" | "authorize" | "void" | "refund" | "refund_poll" | "external_refund" | "createSession";
  state: "reconciling" | "needs_manual_resolution" | "unknown" | "unsettled_confirmed" | "settled";
  reason: string;
  orderId: string | null;
  orderNumber: number | null;
  checkoutId: string | null;
  providerOperationId: string | null;
  amountMinor: string | null;
  currency: string | null;
  candidates: Array<{
    id: string;
    status: string;
    amountMinor: string;
    currency: string;
    createdAt: string | null;
    correlationTag?: string | null;
  }>;
  createdAt: string;
  updatedAt: string;
  allowedResolutions?: Array<"confirm" | "refund_or_void" | "bind_candidate" | "mark_failed">;
  lastErrorCode?: string | null;
  providerStatus?: string | null;
  nextDueAt?: string | null;
};

function derivedRefundLegId(requestId: string, index: number): string {
  const h = createHash("sha256").update(`${requestId}:leg:${index}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function openResolveDialogAndReadOptions(page: Page, operationId: string): Promise<string[]> {
  await page.getByRole("main").getByTestId(`resolve-open-${operationId}`).click();
  const dialog = page.getByRole("dialog", { name: "Resolve payment operation" });
  await expect(dialog).toBeVisible();
  const radios = dialog.locator('input[type="radio"][name="resolution"]');
  const values = await radios.evaluateAll((nodes) =>
    nodes.map((node) => (node as HTMLInputElement).value),
  );
  return values;
}

test.describe("Reconciliation dialog contracts and interrupted refund recovery", () => {
  test("reconciliation dialog enforces operation-and-provider-specific options and honest resolution status", async ({
    page,
  }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);

    const queueItems: ReconciliationQueueItem[] = [
      {
        operationId: "op-stripe-capture-1",
        provider: "stripe",
        kind: "capture",
        state: "unknown",
        reason: "capture_outcome_unknown",
        orderId: fx.plainOrder.id,
        orderNumber: fx.plainOrder.number,
        checkoutId: null,
        providerOperationId: "pi_cap_101",
        amountMinor: "4500",
        currency: "USD",
        candidates: [],
        createdAt: "2026-12-20T09:00:00.000Z",
        updatedAt: "2026-12-20T09:05:00.000Z",
      },
      {
        operationId: "op-stripe-confirm-1",
        provider: "stripe",
        kind: "confirm",
        state: "reconciling",
        reason: "shipping_address_mismatch",
        orderId: null,
        orderNumber: null,
        checkoutId: "chk-stripe-confirm-1",
        providerOperationId: "pi_conf_102",
        amountMinor: "5200",
        currency: "USD",
        candidates: [],
        createdAt: "2026-12-20T09:10:00.000Z",
        updatedAt: "2026-12-20T09:15:00.000Z",
      },
      {
        operationId: "op-stripe-refund-1",
        provider: "stripe",
        kind: "refund",
        state: "needs_manual_resolution",
        reason: "refund_unconfirmed",
        orderId: fx.plainOrder.id,
        orderNumber: fx.plainOrder.number,
        checkoutId: null,
        providerOperationId: "re_st_103",
        amountMinor: "2500",
        currency: "USD",
        candidates: [],
        createdAt: "2026-12-20T09:20:00.000Z",
        updatedAt: "2026-12-20T09:25:00.000Z",
      },
      {
        operationId: "op-paypal-refund-1",
        provider: "paypal",
        kind: "refund",
        state: "needs_manual_resolution",
        reason: "paypal_refund_ambiguous",
        orderId: fx.plainOrder.id,
        orderNumber: fx.plainOrder.number,
        checkoutId: null,
        providerOperationId: null,
        amountMinor: "3100",
        currency: "USD",
        candidates: [
          {
            id: "PAYPAL-REF-901",
            status: "COMPLETED",
            amountMinor: "3100",
            currency: "USD",
            createdAt: "2026-12-20T10:00:00.000Z",
            correlationTag: "corr-pp-901",
          },
        ],
        createdAt: "2026-12-20T09:30:00.000Z",
        updatedAt: "2026-12-20T09:35:00.000Z",
      },
      {
        operationId: "op-braintree-refund-1",
        provider: "braintree",
        kind: "refund",
        state: "needs_manual_resolution",
        reason: "braintree_refund_ambiguous",
        lastErrorCode: "braintree_refund_ambiguous",
        allowedResolutions: ["bind_candidate", "mark_failed"],
        orderId: fx.plainOrder.id,
        orderNumber: fx.plainOrder.number,
        checkoutId: null,
        providerOperationId: null,
        amountMinor: "4200",
        currency: "USD",
        candidates: [
          {
            id: "bt_ref_801",
            status: "submitted_for_settlement",
            amountMinor: "4200",
            currency: "USD",
            createdAt: "2026-12-20T10:05:00.000Z",
            correlationTag: "corr-bt-801",
          },
        ],
        createdAt: "2026-12-20T09:40:00.000Z",
        updatedAt: "2026-12-20T09:45:00.000Z",
      },
      {
        operationId: "op-braintree-late-credit-1",
        provider: "braintree",
        kind: "refund",
        state: "needs_manual_resolution",
        reason: "late_credit_after_failed_refund",
        lastErrorCode: "late_credit_after_failed_refund",
        allowedResolutions: ["confirm", "bind_candidate", "mark_failed"],
        orderId: fx.plainOrder.id,
        orderNumber: fx.plainOrder.number,
        checkoutId: null,
        providerOperationId: "bt_late_ref_909",
        amountMinor: "1800",
        currency: "USD",
        candidates: [],
        createdAt: "2026-12-20T09:46:00.000Z",
        updatedAt: "2026-12-20T09:47:00.000Z",
      },
    ];

    let liveQueue = queueItems.map((item) => ({ ...item }));
    const countsFor = (items: ReconciliationQueueItem[]) => ({
      total: items.length,
      reconciling: items.filter((item) => item.state === "reconciling").length,
      needsManualResolution: items.filter((item) => item.state === "needs_manual_resolution").length,
      unknown: items.filter((item) => item.state === "unknown").length,
    });

    await page.route("**/api/admin/payments/reconciliation**", async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;

      if (req.method() === "GET" && pathname === "/api/admin/payments/reconciliation") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items: liveQueue,
            counts: countsFor(liveQueue),
            workerHealth: {
              oldestUnresolvedAt: "2026-12-20T09:00:00.000Z",
              backlogCount: liveQueue.length,
              lastSuccessAt: "2026-12-20T11:55:00.000Z",
              status: "healthy",
            },
            nextCursor: null,
          }),
        });
        return;
      }

      if (req.method() === "POST" && pathname === "/api/admin/payments/reconciliation/op-stripe-capture-1/resolve") {
        // Contradictory invalid payload: claims resolved=true with providerStatus="cancelled" on confirm.
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            operationId: "op-stripe-capture-1",
            operation: "capture",
            provider: "stripe",
            resolution: "confirm",
            state: "confirmed",
            resolutionStatus: "resolved",
            resolved: true,
            providerStatus: "cancelled",
            nextDueAt: null,
            resolvedBy: "Olive Owner",
            resolvedAt: "2026-12-20T12:00:00.000Z",
          }),
        });
        return;
      }

      if (req.method() === "POST" && pathname === "/api/admin/payments/reconciliation/op-braintree-refund-1/resolve") {
        liveQueue = liveQueue.map((item) =>
          item.operationId === "op-braintree-refund-1"
            ? {
                ...item,
                state: "reconciling",
                reason: "reconciled_provider_pending",
                providerOperationId: "bt_ref_801",
                providerStatus: "submitted_for_settlement",
                nextDueAt: "2026-12-20T18:00:00.000Z",
                updatedAt: "2026-12-20T12:05:00.000Z",
              }
            : item,
        );
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            operationId: "op-braintree-refund-1",
            operation: "refund",
            provider: "braintree",
            resolution: "bind_candidate",
            state: "reconciling",
            resolutionStatus: "provider_pending",
            resolved: false,
            providerStatus: "submitted_for_settlement",
            nextDueAt: "2026-12-20T18:00:00.000Z",
            providerReferenceId: "bt_ref_801",
            resolvedBy: "Olive Owner",
            resolvedAt: "2026-12-20T12:05:00.000Z",
          }),
        });
        return;
      }

      if (req.method() === "POST" && pathname === "/api/admin/payments/reconciliation/op-paypal-refund-1/resolve") {
        liveQueue = liveQueue.filter((item) => item.operationId !== "op-paypal-refund-1");
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            operationId: "op-paypal-refund-1",
            operation: "refund",
            provider: "paypal",
            resolution: "bind_candidate",
            state: "confirmed",
            resolutionStatus: "resolved",
            resolved: true,
            providerStatus: "completed",
            nextDueAt: null,
            providerReferenceId: "PAYPAL-REF-901",
            resolvedBy: "Olive Owner",
            resolvedAt: "2026-12-20T12:10:00.000Z",
          }),
        });
        return;
      }

      await route.continue();
    });

    await page.goto("/settings/payments/reconciliation");
    await expect(page.getByRole("heading", { name: "Payment reconciliation", exact: true })).toBeVisible();
    const main = page.getByRole("main");
    await main.getByTestId("reconciliation-refresh").click();

    for (const item of queueItems) {
      await expect(main.getByTestId(`reconciliation-row-${item.operationId}`)).toBeVisible();
    }

    const dialog = page.getByRole("dialog", { name: "Resolve payment operation" });

    // 1. Stripe capture (unknown): ONLY confirm and mark_failed; NO bind_candidate, NO refund_or_void, NO Stripe candidate copy.
    expect(await openResolveDialogAndReadOptions(page, "op-stripe-capture-1")).toEqual([
      "confirm",
      "mark_failed",
    ]);
    await expect(dialog.locator('input[name="resolution"][value="bind_candidate"]')).toHaveCount(0);
    await expect(dialog.locator('input[name="resolution"][value="refund_or_void"]')).toHaveCount(0);
    await expect(dialog).not.toContainText(/bind to provider refund candidate/i);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // 2. Stripe confirm (reconciling): confirm, refund_or_void, mark_failed; NO bind_candidate.
    expect(await openResolveDialogAndReadOptions(page, "op-stripe-confirm-1")).toEqual([
      "confirm",
      "refund_or_void",
      "mark_failed",
    ]);
    await expect(dialog.locator('input[name="resolution"][value="bind_candidate"]')).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // 3. Stripe refund (needs_manual_resolution): ONLY mark_failed; NO bind_candidate, NO confirm.
    expect(await openResolveDialogAndReadOptions(page, "op-stripe-refund-1")).toEqual(["mark_failed"]);
    await expect(dialog.locator('input[name="resolution"][value="confirm"]')).toHaveCount(0);
    await expect(dialog.locator('input[name="resolution"][value="bind_candidate"]')).toHaveCount(0);
    await expect(dialog.locator('input[name="resolution"][value="refund_or_void"]')).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // 4. PayPal refund (needs_manual_resolution with candidate): confirm, bind_candidate, mark_failed; accurate PayPal/Braintree copy.
    expect(await openResolveDialogAndReadOptions(page, "op-paypal-refund-1")).toEqual([
      "confirm",
      "bind_candidate",
      "mark_failed",
    ]);
    await expect(dialog.locator('input[name="resolution"][value="bind_candidate"]')).toBeChecked();
    await expect(dialog.getByTestId("reconciliation-candidates")).toContainText("PAYPAL-REF-901");
    const paypalBindOption = dialog.locator("label", { has: page.locator('input[value="bind_candidate"]') });
    await expect(paypalBindOption).toContainText("PayPal or Braintree");
    await expect(paypalBindOption).not.toContainText(/Stripe/i);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // 5a. Ordinary Braintree refund (P2-4): ONLY bind_candidate and mark_failed; unsupported generic Confirm is hidden!
    expect(await openResolveDialogAndReadOptions(page, "op-braintree-refund-1")).toEqual([
      "bind_candidate",
      "mark_failed",
    ]);
    await expect(dialog.locator('input[name="resolution"][value="confirm"]')).toHaveCount(0);
    await expect(dialog.locator('input[name="resolution"][value="bind_candidate"]')).toBeChecked();
    await expect(dialog.getByTestId("reconciliation-candidates")).toContainText("bt_ref_801");
    const braintreeBindOption = dialog.locator("label", { has: page.locator('input[value="bind_candidate"]') });
    await expect(braintreeBindOption).toContainText("PayPal or Braintree");
    await expect(braintreeBindOption).not.toContainText(/Stripe/i);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // 5b. Braintree late-credit refund exception (P2-4): Confirm IS offered alongside bind_candidate and mark_failed.
    expect(await openResolveDialogAndReadOptions(page, "op-braintree-late-credit-1")).toEqual([
      "confirm",
      "bind_candidate",
      "mark_failed",
    ]);
    await expect(dialog.locator('input[name="resolution"][value="confirm"]')).toBeVisible();
    await expect(dialog.locator('input[name="resolution"][value="confirm"]')).toBeChecked();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // 6. Contradictory resolved=true + providerStatus="cancelled" payload fails closed and never reports Resolved.
    await main.getByTestId("resolve-open-op-stripe-capture-1").click();
    await expect(dialog).toBeVisible();
    await dialog.locator('input[name="resolution"][value="confirm"]').check();
    await dialog.getByLabel("Audit reason (required)").fill("Attempted confirm with contradictory server payload");
    await dialog.getByTestId("reconciliation-submit").click();
    await expect(dialog.getByTestId("reconciliation-dialog-error")).toContainText(
      /incomplete or contradictory reconciliation response/i,
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(main.getByTestId("reconciliation-resolved-receipts")).toHaveCount(0);
    await expect(main.getByTestId("reconciliation-row-op-stripe-capture-1")).toBeVisible();

    // 7. Non-resolved provider_pending response keeps the row in queue and surfaces warning receipt honestly.
    await main.getByTestId("resolve-open-op-braintree-refund-1").click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Audit reason (required)").fill("Bound Braintree refund candidate awaiting settlement");
    await dialog.getByTestId("reconciliation-submit").click();
    await expect(dialog).toBeHidden();

    const pendingBanner = main.getByTestId("reconciliation-pending-receipts");
    await expect(pendingBanner).toBeVisible();
    await expect(pendingBanner).toContainText("Resolution recorded — operation still open");
    await expect(pendingBanner).toContainText("Provider settlement pending");
    await expect(main.getByTestId("reconciliation-receipt-provider-status-op-braintree-refund-1")).toContainText(
      "submitted_for_settlement",
    );
    await expect(main.getByTestId("reconciliation-receipt-next-due-op-braintree-refund-1")).toBeVisible();
    await expect(main.getByTestId("reconciliation-resolved-receipts")).toHaveCount(0);
    const braintreeRow = main.getByTestId("reconciliation-row-op-braintree-refund-1");
    await expect(braintreeRow).toBeVisible();
    await expect(braintreeRow).toContainText("Reconciling");
    await expect(braintreeRow).toContainText("Provider settlement pending");

    // 8. Valid settled resolution removes the row and shows the Resolved receipt.
    await main.getByTestId("resolve-open-op-paypal-refund-1").click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Audit reason (required)").fill("Verified PayPal refund COMPLETED in dashboard");
    await dialog.getByTestId("reconciliation-submit").click();
    await expect(dialog).toBeHidden();

    await expect(main.getByTestId("reconciliation-resolved-receipts")).toContainText("op-paypal-refund-1");
    await expect(main.getByTestId("reconciliation-row-op-paypal-refund-1")).toHaveCount(0);
  });

  test("interrupted multi-leg refund and approval recovery stays pending across reload and consecutive checks before settling", async ({
    page,
    request,
  }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);

    // Partially fulfill 1 of the 2 Digital pass units so the real Refund UI enters coordinated 2-step mode.
    const detailRes = await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${order.id}`);
    expect(detailRes.status, JSON.stringify(detailRes.json)).toBe(200);
    const firstLineId = (detailRes.json as { lines: Array<{ id: string }> }).lines[0]?.id;
    expect(firstLineId).toBeTruthy();

    const fulfillRes = await engine(request, fx.keys.owner, fx.orgId, "post", `/orders/${order.id}/fulfillments`, {
      lines: [{ orderLineId: firstLineId, quantity: 1 }],
      notifyCustomer: false,
    });
    expect(fulfillRes.status, JSON.stringify(fulfillRes.json)).toBe(201);

    await signIn(page, fx.keys.owner);

    const requestId = `apr-e2e-multi-leg-${order.id.slice(-8)}`;
    const derivedLeg2Id = derivedRefundLegId(requestId, 1);
    const refundPosts: Array<{ key: string }> = [];
    let approvalChecks = 0;
    let orderChecks = 0;
    let leg2Visible = false;

    await page.route(`**/api/admin/orders/${order.id}/refunds`, async (route) => {
      const req = route.request();
      if (req.method() !== "POST" || new URL(req.url()).pathname !== `/api/admin/orders/${order.id}/refunds`) {
        await route.continue();
        return;
      }
      const idempotencyKey = req.headers()["idempotency-key"] ?? "";
      refundPosts.push({ key: idempotencyKey });

      if (idempotencyKey.endsWith(":return")) {
        await route.fulfill({
          status: 202,
          contentType: "application/json",
          headers: { "x-governance-request": requestId },
          body: JSON.stringify({
            status: "pending_approval",
            requestId,
            reason: "Split refund requires owner approval",
            level: 1,
          }),
        });
        return;
      }

      if (idempotencyKey.endsWith(":cancel")) {
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          headers: { "x-governance-request": `req-cancel-${order.id.slice(-8)}` },
          body: JSON.stringify({
            refund: {
              id: "re_step2_cancel_done",
              status: "succeeded",
              amountMinor: 2250,
              currency: "USD",
            },
          }),
        });
        return;
      }

      await route.continue();
    });

    await page.route(`**/api/admin/approvals/${requestId}`, async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      approvalChecks += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          approval: {
            id: requestId,
            action: "cm.payment.refund",
            status: "executed",
            level: 1,
            reason: "Split refund requires owner approval",
            params: {
              idOrNumber: order.id,
              amountMinor: 2250,
              refundLineItems: [{ lineItemId: firstLineId, quantity: 1, restockType: "RETURN" }],
            },
            outcome: {
              ok: true,
              summary: {
                httpStatus: 201,
                resourceKind: "refund",
                hasResourceId: true,
                status: "pending",
                refundLegCount: 2,
                pendingLegCount: 1,
                failedLegCount: 0,
              },
            },
            createdAt: "2026-12-20T10:00:00.000Z",
          },
        }),
      });
    });

    await page.route(`**/api/admin/orders/${order.id}`, async (route) => {
      const req = route.request();
      if (req.method() !== "GET" || new URL(req.url()).pathname !== `/api/admin/orders/${order.id}`) {
        await route.continue();
        return;
      }
      orderChecks += 1;
      const refunds = leg2Visible
        ? [
            { id: requestId, stripeRefundId: "re_leg1_done", status: "succeeded", amountMinor: "1250" },
            { id: derivedLeg2Id, stripeRefundId: "re_leg2_done", status: "succeeded", amountMinor: "1000" },
          ]
        : [
            { id: requestId, stripeRefundId: "re_leg1_done", status: "succeeded", amountMinor: "1250" },
          ];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          refunds,
          paymentTransactions: [],
          refundPlans: [],
        }),
      });
    });

    await page.goto(`/orders/${order.id}/refund`);
    await expect(page.getByRole("heading", { name: "Refund", exact: true })).toBeVisible();
    const main = page.getByRole("main");

    await main.getByLabel("Quantity of Digital pass to refund (fulfilled)").fill("1");
    await main.getByLabel("Quantity of Digital pass to refund (unfulfilled)").fill("1");
    await main.getByLabel("Reason for refund").fill("Split recovery browser regression");

    await expect(main.getByTestId("refund-coordinated-plan")).toBeVisible();
    const refundButton = main.locator('button[data-archway-action="cm.payment.refund"]');
    await expect(refundButton).toBeEnabled();
    await refundButton.click();

    const confirmDialog = page.getByRole("dialog", { name: "Confirm 2-step refund" });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole("button", { name: /^Refund \$/ }).click();

    // Step 1 returned 202 pending_approval; Step 2 must not be dispatched.
    await expect(main.getByTestId("refund-leg-receipt-return")).toContainText("Needs approval");
    await expect(main.getByTestId("refund-leg-receipt-cancel")).toContainText("Not started");
    await expect(main.getByTestId("check-pending-approval")).toBeVisible();
    expect(refundPosts).toHaveLength(1);
    const step1Key = refundPosts[0]?.key ?? "";
    expect(step1Key.endsWith(":return")).toBe(true);
    const baseKey = step1Key.slice(0, -":return".length);

    // Reload #1 (simulates browser close/reopen while waiting for approval): UI recovers pending approval honestly.
    await page.reload();
    await expect(main.getByTestId("refund-leg-receipt-return")).toContainText("Needs approval");
    await expect(main.getByTestId("refund-leg-receipt-cancel")).toContainText("Not started");
    await expect(main.getByTestId("check-pending-approval")).toBeVisible();

    // Status check #1: approval executed with refundLegCount=2, but only leg 1 is visible -> transitions to Pending at provider with 0 Step 2 POSTs.
    await main.getByTestId("check-pending-approval").click();
    await expect(main.getByTestId("refund-leg-receipt-return")).toContainText("Pending at provider");
    await expect(main.getByTestId("refund-leg-receipt-cancel")).toContainText("Not started");
    await expect(main.getByTestId("check-pending-refund")).toBeVisible();
    expect(approvalChecks).toBe(1);
    expect(orderChecks).toBe(1);
    expect(refundPosts.filter((p) => p.key.endsWith(":cancel"))).toHaveLength(0);

    // Reload #2 (simulates browser close/reopen after expectedLegCount=2 was persisted): UI recovers pending_provider honestly.
    await page.reload();
    await expect(main.getByTestId("refund-leg-receipt-return")).toContainText("Pending at provider");
    await expect(main.getByTestId("refund-leg-receipt-cancel")).toContainText("Not started");
    await expect(main.getByTestId("check-pending-refund")).toBeVisible();

    // Two consecutive status checks while leg 2 is still missing: BOTH keep Step 1 pending and send ZERO premature Step 2 POSTs!
    for (const expectedCheckCount of [2, 3]) {
      await main.getByTestId("check-pending-refund").click();
      await expect.poll(() => orderChecks).toBe(expectedCheckCount);
      await expect.poll(() => approvalChecks).toBe(expectedCheckCount);
      await expect(main.getByTestId("refund-leg-receipt-return")).toContainText("Pending at provider");
      await expect(main.getByTestId("refund-leg-receipt-cancel")).toContainText("Not started");
      await expect(page).toHaveURL(new RegExp(`/orders/${order.id}/refund$`));
      expect(refundPosts.filter((p) => p.key.endsWith(":cancel"))).toHaveLength(0);
    }

    // Leg 2 now appears as succeeded -> next status check settles Step 1 and dispatches Step 2 with the exact preserved :cancel key.
    leg2Visible = true;
    await main.getByTestId("check-pending-refund").click();
    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}$`));

    const cancelPosts = refundPosts.filter((p) => p.key.endsWith(":cancel"));
    expect(cancelPosts).toEqual([{ key: `${baseKey}:cancel` }]);

    const leftoverIntentKeys = await page.evaluate((id) => {
      const keys: string[] = [];
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const key = sessionStorage.key(i);
        if (key && key.startsWith("archway:refund-intent:") && key.endsWith(id)) keys.push(key);
      }
      return keys;
    }, order.id);
    expect(leftoverIntentKeys).toEqual([]);
  });

  test("live governed refund approval flow: staff requests refund, owner approves, order reflects refund", async ({
    page,
    request,
  }) => {
    const fx = loadFixture();
    const order = await stripePaidOrder(request, fx);

    // 1. Sam Staff signs in and requests a governed refund through the live Admin UI -> real e2e-engine.mjs.
    await signIn(page, fx.keys.staff);
    await page.route(`**/api/admin/orders/${order.id}/refunds`, async (route) => {
      const req = route.request();
      if (req.method() === "POST" && new URL(req.url()).pathname === `/api/admin/orders/${order.id}/refunds`) {
        await route.continue({
          headers: {
            ...req.headers(),
            "x-archway-approval": "required",
          },
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`/orders/${order.id}/refund`);
    const main = page.getByRole("main");
    await main.getByLabel("Refund amount").fill("10.00");
    await main.getByLabel("Reason for refund").fill("Staff governed refund request");
    await main.getByRole("button", { name: "Refund $10.00" }).click();
    await page.getByRole("dialog", { name: "Confirm refund" }).getByRole("button", { name: "Refund $10.00" }).click();

    await expect(page).toHaveURL(new RegExp(`/orders/${order.id}/refund$`));
    const recovery = main.getByTestId("server-refund-recovery");
    await expect(recovery).toBeVisible();
    await expect(recovery.getByTestId("server-recovery-item-pending_approval")).toBeVisible();
    const approvalLink = recovery.getByRole("link", { name: "View approval request" }).first();
    await expect(approvalLink).toBeVisible();
    const approvalHref = await approvalLink.getAttribute("href");
    expect(approvalHref).toMatch(/^\/approvals\/[0-9a-f-]+$/);

    // 2. Reloading the refund page recovers the live server-backed pending approval from PostgreSQL.
    await page.reload();
    await expect(main.getByTestId("server-refund-recovery")).toBeVisible();
    await expect(main.getByTestId("server-recovery-item-pending_approval")).toBeVisible();

    // 3. Four-eyes rule: Sam Staff cannot self-approve the refund request.
    await page.goto(approvalHref!);
    await expect(main.getByText(/Four-eyes rule: you requested this action/i)).toBeVisible();
    await expect(main.getByRole("button", { name: "Approve & run" })).toBeDisabled();

    // 4. Olive Owner approves and executes the refund on /approvals/<id>.
    await signIn(page, fx.keys.owner);
    await page.goto(approvalHref!);
    await main.getByLabel(/Decision note/i).fill("Approved live refund in browser smoke");
    await main.getByRole("button", { name: "Approve & run" }).click();
    await expect(main.getByRole("status").filter({ hasText: "Request approved and executed" })).toBeVisible();

    // 5. The real order detail page now reflects the executed refund.
    await page.goto(`/orders/${order.id}`);
    await expect(main.getByText("-$10.00").first()).toBeVisible();
    await expect(main.getByText("Refund succeeded").first()).toBeVisible();
    await expect(page.getByText("Partially refunded").first()).toBeVisible();
  });
});
