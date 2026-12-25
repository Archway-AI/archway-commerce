// What the fulfilment-order actions do when governance lets them run (spread into buildExecutors, src/governance/executors.ts). Each one reads its
// plain-JSON parameters again with the parsers the planners used. The requester's name is what a hold, a move and a release record as `by`.
import type { CaptureDeps } from "../orders/capture.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx } from "../db/client.ts";
import { GovernanceError } from "../governance/port.ts";
import type { Params } from "../governance/port.ts";
import type { Executor, Executors, ExecResult } from "../governance/run.ts";
import { createZone, deleteZone, settingsInput, setLocalDeliverySettings, updateZone, zoneInput } from "./local-delivery.ts";
import { resetTemplate, setTemplate, templateInput } from "./packing-slip.ts";
import { holdFulfillmentOrder, holdInput, releaseFulfillmentOrderHold, releaseInput, rescheduleFulfillmentOrder, rescheduleInput } from "./holds.ts";
import { currentShopSettings } from "../shop/settings.ts";
import { carrierPortsFromSettings } from "./shop-ports.ts";
import type { RateOptions } from "./shop-ports.ts";
import { buyInput, buyShippingLabel, voidShippingLabel } from "./labels.ts";
import { ledgerEntryView, recordManualAdjustment } from "./label-ledger.ts";
import { eventInput, eventView, recordShipmentEvent, syncCarrierTracking } from "./events.ts";
import type { Recorded } from "./events.ts";
import { moveFulfillmentOrder, moveInput } from "./move.ts";
import type { CarrierPorts } from "./carrier-port.ts";
import { fulfillmentView } from "../orders/views.ts";
import { viewOf } from "./orders.ts";

const text = (p: Params, name: string) => p[name] as string;

export type FulfillmentExecutorDeps = {
  /** After a commit: send the webhooks and mail it queued. */
  background: (db: Db) => void;
  /** A nonempty map overrides the shop’s tracking provider in tests. */
  carriers?: CarrierPorts;
  /** Test seams for the shop's label provider (local base URLs); the providers' own hosts when omitted. */
  rateOptions?: RateOptions;
  payment?: CaptureDeps;
};

export function fulfillmentOrderExecutors({ background, carriers = {}, rateOptions, payment }: FulfillmentExecutorDeps): Executors {
  const ok = (body: unknown, status: 200 | 201 = 200): ExecResult => ({ status, body });
  const write = (status: 200 | 201, run: (tx: Tx, orgId: string, p: Params) => Promise<unknown>): Executor => async ({ db, orgId }, p) => {
    const body = await withTx(db, (tx) => run(tx, orgId, p), { orgId });
    background(db);
    return { status, body };
  };
  // The template renders personal data for staff, so only a person may change it. Checked here as well as in the route: an agent's request that reached the ledger by
  // any other path still does not run.
  const person = (run: Executor): Executor => async (ctx, p) => {
    if (ctx.requester.kind !== "person") throw new GovernanceError(403, "person_only", "only a person can change the packing slip template");
    return run(ctx, p);
  };
  return {
    "cm.packing_slip_template.set": person(write(200, (tx, orgId, p) => setTemplate(tx, orgId, templateInput(p.body), typeof p.expectedVersion === "number" ? p.expectedVersion : null))),
    "cm.packing_slip_template.reset": person(write(200, (tx, orgId) => resetTemplate(tx, orgId))),
    "cm.local_delivery.settings_set": write(200, (tx, orgId, p) => setLocalDeliverySettings(tx, orgId, text(p, "id"), settingsInput(p.body))),
    "cm.local_delivery.zone_create": write(201, (tx, orgId, p) => createZone(tx, orgId, text(p, "id"), zoneInput(p.body, true))),
    "cm.local_delivery.zone_update": write(200, (tx, orgId, p) => updateZone(tx, orgId, text(p, "id"), typeof p.expectedVersion === "number" ? p.expectedVersion : null, zoneInput(p.body, false))),
    "cm.local_delivery.zone_delete": write(200, (tx, orgId, p) => deleteZone(tx, orgId, text(p, "id"), typeof p.expectedVersion === "number" ? p.expectedVersion : null)),
    "cm.fulfillment_event.create": async ({ db, orgId }, p) => {
      const raw = Array.isArray(p.events) ? p.events as Record<string, unknown>[] : [];
      const source = typeof p.source === "string" ? p.source : "manual";
      const now = new Date();
      const done = await withTx(db, async (tx) => {
        const recorded = [];
        let last: Recorded | null = null;
        for (const e of raw) {
          last = await recordShipmentEvent(tx, orgId, text(p, "id"), eventInput(e), source, typeof e.externalId === "string" ? e.externalId : null, now);
          recorded.push(last);
        }
        return { recorded, last };
      }, { orgId });
      background(db);
      return ok({
        events: done.recorded.flatMap((r) => (r.event ? [eventView(r.event)] : [])), duplicates: done.recorded.filter((r) => !r.event).length,
        fulfillment: done.last ? fulfillmentView(done.last.fulfillment) : null,
      }, 201);
    },
    "cm.fulfillment.sync_tracking": async ({ db, orgId }, p) => {
      // currentShopSettings: an approval that runs later, outside the request that asked, still gets this shop's own sealed keys.
      const ports = Object.keys(carriers).length ? carriers : carrierPortsFromSettings(await currentShopSettings(db, orgId));
      const { lastId: _cursor, ...result } = await syncCarrierTracking(db, ports, orgId, { deadline: Date.now() + 25_000, fulfillmentId: typeof p.id === "string" ? p.id : undefined });
      background(db);
      return ok(result);
    },
    // Shipping labels (src/fulfillment/labels.ts). The shop's settings are read when the request runs: an approval that runs later uses the provider and key the shop has then.
    "cm.shipping_label.buy": async ({ db, orgId, requestId }, p) => {
      const done = await buyShippingLabel(db, orgId, buyInput(p), await currentShopSettings(db, orgId), rateOptions, { ...payment, requestId });
      background(db);
      return ok(done, 201);
    },
    // A carrier charge or credit on a bought label that came on an invoice, not by webhook: one ledger entry per request (or per providerReference).
    "cm.shipping_label.record_adjustment": async ({ db, orgId, requestId }, p) => {
      const done = await withTx(db, (tx) => recordManualAdjustment(tx, orgId, text(p, "id"), p.body, requestId), { orgId });
      background(db);
      return ok({ entry: ledgerEntryView(done.entry), created: done.created }, done.created ? 201 : 200);
    },
    "cm.shipping_label.void": async ({ db, orgId }, p) => ok(await voidShippingLabel(db, orgId, text(p, "id"), await currentShopSettings(db, orgId), rateOptions)),
    "cm.fulfillment_order.move": async ({ db, orgId, requester }, p) => {
      const done = await withTx(db, (tx) => moveFulfillmentOrder(tx, orgId, text(p, "id"), moveInput(p.body), requester.display, new Date()), { orgId });
      background(db);
      return ok({
        originalFulfillmentOrder: viewOf(done.snapshot, done.original), movedFulfillmentOrder: viewOf(done.snapshot, done.moved),
        remainingFulfillmentOrder: done.remaining ? viewOf(done.snapshot, done.remaining) : null, forced: done.forced,
      });
    },
    "cm.fulfillment_order.hold": async ({ db, orgId, requester }, p) => {
      const done = await withTx(db, (tx) => holdFulfillmentOrder(tx, orgId, text(p, "id"), holdInput(p.body), requester.display, new Date()), { orgId });
      background(db);
      return ok({ fulfillmentOrder: viewOf(done.snapshot, done.fo), fulfillmentHold: { id: done.hold.id, handle: done.hold.handle, reason: done.hold.reason, reasonNotes: done.hold.reasonNotes } });
    },
    "cm.fulfillment_order.release_hold": async ({ db, orgId, requester }, p) => {
      const done = await withTx(db, (tx) => releaseFulfillmentOrderHold(tx, orgId, text(p, "id"), releaseInput(p.body), requester.display, new Date()), { orgId });
      background(db);
      return ok({ fulfillmentOrder: viewOf(done.snapshot, done.fo) });
    },
    "cm.fulfillment_order.reschedule": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => rescheduleFulfillmentOrder(tx, orgId, text(p, "id"), rescheduleInput(p.body), new Date()), { orgId });
      background(db);
      return ok({ fulfillmentOrder: viewOf(done.snapshot, done.fo) });
    },
  };
}
