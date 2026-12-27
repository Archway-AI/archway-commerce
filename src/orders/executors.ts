// What each order, fulfilment and draft-order action does when governance lets it run (src/governance/executors.ts spreads this file into
// buildExecutors). Each executor reads its plain-JSON parameters and validates them again with the parsers the planners in admin.ts used, so
// a stored request cannot carry what the route would have refused.
//
// A fulfilment by a provider is three steps, because the provider is an outside service and is never called inside a database transaction:
// the fulfilment is written `pending` (stock taken out), the port is asked (idempotent on the fulfilment's id), and the answer is written back.
// If the provider refuses, the fulfilment becomes `failure` and its stock goes back; the caller gets the refusal.
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { draftOrders, fulfillments, orderPaymentSchedules } from "../db/schema.ts";
import type { Db, Tx } from "../db/client.ts";
import { readers, WriteError } from "../admin/input.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { announceCreated, captureBeforeShipping, applyShipment, cancelFulfillment, createFulfillment, createInput, fulfillmentPayload, updateFulfillment, updateInput } from "../fulfillment/service.ts";
import { FulfillmentPortError } from "../fulfillment/port.ts";
import type { FulfillmentPorts } from "../fulfillment/port.ts";
import { fulfillmentPortsFromSettings } from "../fulfillment/shop-ports.ts";
import type { FulfillmentOptions } from "../fulfillment/shop-ports.ts";
import { StubFulfillmentProvider } from "../fulfillment/stub.ts";
import type { Params } from "../governance/port.ts";
import type { Executors, ExecResult } from "../governance/run.ts";
import { logger } from "../ops/log.ts";
import { currentShopSettings } from "../shop/settings.ts";
import { setOrderOpen } from "./archive.ts";
import { personOnly } from "../governance/person-only.ts";
import { captureAuthorizedOrder, voidAuthorizedOrder } from "./capture.ts";
import { collectOrderBalance } from "./deferred-balance.ts";
import { cancelInput, cancelOrder } from "./cancel.ts";
import { pendingPaymentInput, completeDraft, createDraft, deleteDraft, draftInput, draftViewWithTax, quoteDraftTax, updateDraft } from "./drafts.ts";
import type { DraftInput } from "./drafts.ts";
import { editOrder, editInput } from "./edit.ts";
import { settleEditTaxQuietly } from "./edit-tax.ts";
import { editExecutors } from "./edit-executors.ts";
import { iso } from "./common.ts";
import { fulfillmentView, orderBrief } from "./views.ts";
import { revokeStatusLinks, updateOrder, updateOrderInput } from "./update.ts";

export type OrderExecutorDeps = {
  email?: EmailDeps;
  stripe?: StripePort;
  /** What the draft-order payment link needs from the checkout settings: the public URLs and the environment tag. */
  checkout?: Pick<CheckoutDeps, "publicUrl" | "storefrontUrl" | "tag" | "tax" | "taxFor" | "registry" | "adyenGateway"> & Partial<Pick<CheckoutDeps, "checkoutOrigin">>;
  /** The providers fulfilments can go through, by name. Omitted: the stub, and the 3PLs whose sealed credentials the request's shop has set. */
  fulfillment?: FulfillmentPorts;
  /** Test seams for the shop's own 3PL adapters: local base URLs. A shop's settings never name a host. */
  fulfillmentOptions?: FulfillmentOptions;
  outbox?: unknown;
  /** The one shop this deployment takes payments for; a payment link for another shop is refused (src/ops/payments-shop.ts). */
  paymentsShop?: string;
};

const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;
const DEFAULT_PORTS: FulfillmentPorts = { stub: new StubFulfillmentProvider() };
/**
 * Run after a draft write has taken the customers' rows. A request is made, and its parameters stored, before it runs: an erasure of a person the draft names may run in between, find nothing
 * of theirs locked, and scrub the stored parameters. The write waited for that erasure at the lock, and holds the parameters it read before, which still carry the erased person's data. So the write
 * reads the stored parameters again, now the erasure is over, and runs on those. When the erasure took them whole (the request was the erased person's alone) nothing is left to run: the request fails
 * with a 409 and writes nothing.
 */
const afterLockParams = (orgId: string, requestId: string, parse: (body: unknown) => DraftInput) => async (tx: Tx): Promise<DraftInput> => {
  const { rows } = await tx.execute<{ params: Params }>(sql`select params from base.cm__gov_requests where org_id = ${orgId} and id = ${requestId}`);
  const stored = rows[0]?.params;
  if (!stored || (stored as { redacted?: unknown }).redacted === true) throw new WriteError(409, "the data this request carried was erased before it ran; it was not run");
  return parse(stored.body);
};
const DEFAULT_PAY = { publicUrl: "http://127.0.0.1:4318", storefrontUrl: "http://127.0.0.1:3000", tag: { env: "local", host: "127.0.0.1:4318" } };

export function orderExecutors(deps: OrderExecutorDeps, background: (db: Db) => void): Executors {
  // Each request reads its own shop's credentials: one shop's ShipBob token never ships another shop's order. The stub stays this process's one instance.
  // An approved request run later, outside its request's settings scope, reads the shop's settings from the database (currentShopSettings).
  const portsOf = async (db: Db, orgId: string): Promise<FulfillmentPorts> =>
    deps.fulfillment ?? { ...fulfillmentPortsFromSettings(await currentShopSettings(db, orgId), deps.fulfillmentOptions), ...DEFAULT_PORTS };
  const run = <T>(db: Db, fn: Parameters<typeof withTx<T>>[1]) => withTx(db, fn);
  /** After a commit: send the mail it queued (shipping confirmations) and the storefront webhooks. */
  const after = (db: Db) => { background(db); if (deps.email) void deliverEmailsInBackground(db, deps.email); };
  const ok = (status: 200 | 201, body: unknown): ExecResult => ({ status, body });

  const executors: Executors = {
    ...editExecutors({ stripe: deps.stripe, pay: deps.checkout ?? DEFAULT_PAY, paymentsShop: deps.paymentsShop }, after),
    "cm.fulfillment.create": async ({ db, orgId, requestId }, p) => {
      const input = createInput(p.body);
      const ref = text(p, "idOrNumber");
      const now = new Date();
      if (input.provider === "manual") {
        await captureBeforeShipping(db, orgId, ref, requestId, deps);
        const done = await run(db, async (tx) => {
          const made = await createFulfillment(tx, orgId, ref, input, now, requestId);
          if (made.created) await announceCreated(tx, made.order, made.fulfillment);
          return made;
        });
        after(db);
        return ok(201, { fulfillment: fulfillmentView(done.fulfillment, done.lines), order: orderBrief(done.order) });
      }
      const ports = await portsOf(db, orgId);
      const port = Object.hasOwn(ports, input.provider) ? ports[input.provider] : undefined;
      if (!port) throw new WriteError(400, `provider must be manual or one of ${Object.keys(ports).join(", ") || "(none configured)"}`);
      await captureBeforeShipping(db, orgId, ref, requestId, deps);
      const made = await run(db, (tx) => createFulfillment(tx, orgId, ref, input, now, requestId));
      if (made.fulfillment.providerRef) return ok(201, { fulfillment: fulfillmentView(made.fulfillment, made.lines), order: orderBrief(made.order) });
      if (made.fulfillment.status !== "pending") throw new WriteError(502, "The fulfilment provider refused this shipment");
      const unknown = (error: unknown) => Object.assign(
        new WriteError(502, `The shipment outcome is unknown: ${error instanceof Error ? error.message : String(error)}. Retry the same request.`),
        { outcomeUnknown: true },
      );
      let shipment;
      try {
        shipment = await port.createShipment({
          reference: made.fulfillment.id, orderNumber: made.order.number, shipTo: made.order.shippingAddress,
          lines: made.lines.map((l) => ({ sku: l.sku, title: l.title, variantTitle: l.variantTitle, quantity: l.quantity })),
        });
        if (shipment.status === "cancelled" || shipment.status === "failure") throw new FulfillmentPortError("rejected", `the provider answered ${shipment.status}`);
      } catch (error) {
        if (!(error instanceof FulfillmentPortError) || error.code !== "rejected") throw unknown(error);
        logger.warn("fulfillment.provider_refused", { orgId, fulfillmentId: made.fulfillment.id, provider: input.provider, reason: error instanceof Error ? error.message : String(error) });
        await run(db, (tx) => cancelFulfillment(tx, orgId, made.fulfillment.id, null, new Date(), "failure")).catch((error) => { throw unknown(error); });
        after(db);
        throw new WriteError(502, `the fulfilment provider ${input.provider} did not take the shipment: ${error instanceof Error ? error.message : String(error)}`);
      }
      const done = await run(db, async (tx) => {
        const applied = await applyShipment(tx, orgId, made.fulfillment.id, shipment as typeof shipment & { status: "pending" | "open" | "success" }, new Date());
        if (applied.recorded) await announceCreated(tx, applied.order, applied.fulfillment);
        return applied;
      }).catch((error) => { throw unknown(error); });
      after(db);
      return ok(201, { fulfillment: fulfillmentView(done.fulfillment, made.lines), order: orderBrief(done.order) });
    },

    "cm.fulfillment.update": async ({ db, orgId }, p) => {
      const done = await run(db, (tx) => updateFulfillment(tx, orgId, text(p, "id"), version(p), updateInput(p.body), new Date()));
      after(db);
      return ok(200, { fulfillment: fulfillmentView(done.fulfillment), order: orderBrief(done.order) });
    },

    "cm.fulfillment.cancel": async ({ db, orgId }, p) => {
      const id = text(p, "id");
      // A provider's shipment is stopped first (outside any transaction). One that has left cannot be cancelled here.
      const [row] = await db.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id))).limit(1);
      if (!row) throw new WriteError(404, "fulfillment not found");
      if (row.provider !== "manual" && row.status === "pending" && !row.providerRef) {
        throw new WriteError(409, "Retry creation to resolve the pending shipment before cancelling it");
      }
      if (row.provider !== "manual" && row.providerRef && row.status !== "cancelled" && row.status !== "failure") {
        const ports = await portsOf(db, orgId);
        const port = Object.hasOwn(ports, row.provider) ? ports[row.provider] : undefined;
        if (!port) throw new WriteError(409, `provider ${row.provider} is not configured on this server, so its shipment cannot be cancelled`);
        try {
          await port.cancelShipment(row.providerRef);
        } catch (error) {
          if (error instanceof FulfillmentPortError && error.code === "not_found") { /* the provider never had it: cancel it here */ }
          else if (error instanceof FulfillmentPortError && error.code === "shipped") throw new WriteError(409, `the shipment has already left the warehouse: ${error.message}`);
          else throw new WriteError(502, `the fulfilment provider ${row.provider} did not cancel the shipment: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const done = await run(db, (tx) => cancelFulfillment(tx, orgId, id, version(p), new Date()));
      after(db);
      return ok(200, { fulfillment: fulfillmentView(done.fulfillment), order: orderBrief(done.order) });
    },

    "cm.order.update": async ({ db, orgId, requester }, p) => {
      const order = await run(db, (tx) => updateOrder(tx, orgId, text(p, "idOrNumber"), p.expectedVersion === undefined ? null : version(p), updateOrderInput(p.body), new Date(), requester.display));
      after(db);
      return ok(200, { order: orderBrief(order) });
    },

    "cm.order.close": async ({ db, orgId }, p) => {
      const order = await run(db, (tx) => setOrderOpen(tx, orgId, text(p, "idOrNumber"), false, new Date()));
      after(db);
      return ok(200, { order: orderBrief(order) });
    },

    "cm.order.open": async ({ db, orgId }, p) => {
      const order = await run(db, (tx) => setOrderOpen(tx, orgId, text(p, "idOrNumber"), true, new Date()));
      after(db);
      return ok(200, { order: orderBrief(order) });
    },

    "cm.order.revoke_status_links": async ({ db, orgId }, p) => {
      const order = await run(db, (tx) => revokeStatusLinks(tx, orgId, text(p, "idOrNumber"), new Date()));
      return ok(200, { order: orderBrief(order), statusLinksRevoked: true });
    },

    "cm.order.edit": async ({ db, orgId }, p) => {
      const done = await editOrder(db, deps.stripe, orgId, text(p, "idOrNumber"), editInput(p.body), new Date());
      after(db);
      await settleEditTaxQuietly(db, deps.stripe, orgId, done.edit.id);
      return ok(201, { edit: { id: done.edit.id, priceDifferenceMinor: done.edit.priceDifferenceMinor.toString(), changes: done.edit.changes, by: done.edit.actor, note: done.edit.note, created: iso(done.edit.createdAt) }, order: orderBrief(done.order) });
    },

    // Without Stripe there is no saved card and no payment link: the action has no executor and is refused before anything is stored.
    ...(deps.stripe ? {
      "cm.order.collect_balance": async ({ db, orgId }: { db: Db; orgId: string }, p: Params) => {
        const done = await collectOrderBalance(db, { stripe: deps.stripe!, pay: deps.checkout ?? DEFAULT_PAY }, orgId, text(p, "idOrNumber"), p.scheduleId as string | undefined);
        after(db);
        return ok(200, done);
      },
    } : {}),

    "cm.orders.capture": personOnly("capture an authorization", async ({ db, orgId, requestId, requester }, p) => {
      const amountMinor = p.amountMinor === undefined ? undefined : readers.minor(p.amountMinor, "amountMinor");
      const order = await captureAuthorizedOrder(db, orgId, text(p, "orderId"), { ...deps, requestId, actor: requester.display, amountMinor });
      after(db);
      return ok(200, { order: orderBrief(order) });
    }),

    "cm.orders.void": personOnly("void an authorization", async ({ db, orgId, requestId, requester }, p) => {
      const order = await voidAuthorizedOrder(db, orgId, text(p, "orderId"), { ...deps, requestId, actor: requester.display });
      after(db);
      return ok(200, { order: orderBrief(order) });
    }),

    "cm.order.cancel": async ({ db, orgId, requestId, requester }, p) => {
      const input = cancelInput(p.body);
      if (input.cancelSubscription && requester.app) throw new WriteError(403, "The app does not own this subscription contract");
      const { order, contract } = await cancelOrder(db, deps.stripe, orgId, requestId, text(p, "idOrNumber"), input, requester.display, new Date(), deps, {
        expectedVersion: p.expectedVersion === undefined ? undefined : version(p), app: requester.app,
      });
      // A draft order's payment link is closed so nobody pays for an order that is gone. Best effort: the webhook ignores a payment on a cancelled order's session.
      if (deps.stripe && order.stripeCheckoutSessionId && !order.manualPayment && order.draftOrderId && order.financialStatus === "pending") {
        await deps.stripe.expireSession(order.stripeCheckoutSessionId, STRIPE_CLIENT_CALL).catch((error) => logger.warn("order.cancel.session_not_expired", { orgId, orderId: order.id, reason: error instanceof Error ? error.message : String(error) }));
      }
      // A pre-order balance's payment link is closed too, so the buyer cannot pay a balance the cancel ended. Best effort: a payment that still
      // arrives is booked on the cancelled order, as money to give back.
      if (deps.stripe) {
        const links = await db.select({ id: orderPaymentSchedules.paymentSessionId }).from(orderPaymentSchedules).where(and(eq(orderPaymentSchedules.orgId, orgId),
          eq(orderPaymentSchedules.orderId, order.id), eq(orderPaymentSchedules.status, "cancelled"), isNotNull(orderPaymentSchedules.paymentSessionId)));
        await Promise.all(links.map((l) => deps.stripe!.expireSession(l.id!, STRIPE_CLIENT_CALL).catch((error) => logger.warn("order.cancel.balance_link_not_expired", { orgId, orderId: order.id, reason: error instanceof Error ? error.message : String(error) }))));
      }
      after(db);
      return ok(200, { order: orderBrief(order), ...(input.cancelSubscription ? { subscriptionContract: contract } : {}) });
    },

    "cm.draft_order.create": async ({ db, orgId, requestId }, p) => {
      const input = draftInput(p.body, true);
      // The tax is asked of Stripe Tax first, outside the transaction that saves the draft. The params are read again under the lock (an erasure may
      // have taken them since); a draft that changed is refused by the tax quote's fingerprint.
      const quote = await quoteDraftTax(db, deps.stripe, orgId, null, input);
      const draft = await run(db, (tx) => createDraft(tx, orgId, input, new Date(), quote, afterLockParams(orgId, requestId, (body) => draftInput(body, true))));
      after(db);
      return ok(201, { draftOrder: await draftViewWithTax(db, draft) });
    },
    "cm.draft_order.update": async ({ db, orgId, requestId }, p) => {
      const input = draftInput(p.body, false);
      const [current] = await db.select().from(draftOrders).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, text(p, "id"))));
      const quote = current && current.status === "open" ? await quoteDraftTax(db, deps.stripe, orgId, current, input) : null;
      const draft = await run(db, (tx) => updateDraft(tx, orgId, text(p, "id"), version(p), input, new Date(), quote, afterLockParams(orgId, requestId, (body) => draftInput(body, false))));
      after(db);
      return ok(200, { draftOrder: await draftViewWithTax(db, draft) });
    },
    "cm.draft_order.delete": async ({ db, orgId }, p) => {
      const gone = await run(db, (tx) => deleteDraft(tx, orgId, text(p, "id"), version(p)));
      after(db);
      return ok(200, gone);
    },
    "cm.draft_order.complete": async ({ db, orgId, requestId, resumed, startedAt }, p) => {
      const done = await completeDraft(db, deps.stripe, deps.checkout ?? DEFAULT_PAY, orgId, requestId, text(p, "id"), version(p), pendingPaymentInput(p.paymentPending), { resumed, since: startedAt });
      after(db);
      return ok(201, { draftOrder: await draftViewWithTax(db, done.draft), order: orderBrief(done.order), paymentUrl: done.paymentUrl });
    },
  };
  return executors;
}

export { fulfillmentPayload };
