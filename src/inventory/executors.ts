// What each inventory action does when governance lets it run. Each reads its plain-JSON parameters and validates them again with the parsers the
// planners in routes.ts used, so a stored request cannot carry what the route would have refused. A stock change records who made it (the
// governance requester's display) in the ledger, the way src/orders/timeline.ts records a comment's author.
import { updateVariant } from "../admin/variants.ts";
import { object } from "../admin/input.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import type { Write } from "../content/executors.ts";
import { activationInput, inventoryItemInput, adjustInput, moveInput, receiveIncomingInput, setQuantitiesInput, shipmentCreateInput, shipmentReceiveInput, shipmentUpdateInput, thresholdInput, transferCreateInput, transferReceiveInput, transferUpdateInput } from "./input.ts";
import { toggleActivation } from "./activation.ts";
import { activateLevel, adjustQuantities, receiveIncoming, setThreshold } from "./ops.ts";
import { moveQuantities } from "./unavailable.ts";
import { removeWaitlistEntry } from "./waitlist.ts";
import { createShipment, deleteShipment, draftedQuantities, receiveShipment, shipShipment, updateShipment } from "./shipments.ts";
import { cancelTransfer, createTransfer, deleteTransfer, markTransferReady, receiveTransfer, shipTransfer, updateTransfer } from "./transfers.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;
const maybeVersion = (p: Params) => (typeof p.expectedVersion === "number" ? p.expectedVersion : undefined);

export function inventoryExecutors(write: Write): Executors {
  return {
    "cm.inventory.toggle_activation": write(200, (tx, org, p) => toggleActivation(tx, org, body(p))),
    "cm.inventory.activate": (ctx, params) => write(201, (tx, org, p) =>
      activateLevel(tx, org, activationInput(body(p)), ctx.requester.display))(ctx, params),
    "cm.inventory.item_update": write(200, (tx, org, p) => updateVariant(tx, org, text(p, "id"), version(p), inventoryItemInput(body(p)))),
    "cm.inventory.adjust": (ctx, params) => write(200, (tx, org, p) => adjustQuantities(tx, org,
      p.setQuantities === undefined ? adjustInput(body(p)) : setQuantitiesInput(object(p.setQuantities, "setQuantities")), ctx.requester.display))(ctx, params),
    "cm.inventory.move": (ctx, params) => write(200, (tx, org, p) => moveQuantities(tx, org, moveInput(body(p)), ctx.requester.display))(ctx, params),
    "cm.inventory.receive_incoming": (ctx, params) => write(200, (tx, org, p) => receiveIncoming(tx, org, receiveIncomingInput(body(p)), ctx.requester.display))(ctx, params),
    "cm.inventory.set_threshold": write(200, (tx, org, p) => setThreshold(tx, org, text(p, "id"), thresholdInput(body(p)))),
    "cm.inventory.transfer_ready": write(200, async (tx, org, p) => {
      if (p.id === undefined) return createTransfer(tx, org, transferCreateInput(body(p)), true);
      const result = await markTransferReady(tx, org, text(p, "id"), version(p));
      const picked = await draftedQuantities(tx, org, result.inventoryTransfer.id);
      return { ...result, picked: Object.fromEntries(picked) };
    }),
    "cm.inventory.transfer_create": write(201, (tx, org, p) => createTransfer(tx, org, transferCreateInput(body(p)))),
    "cm.inventory.transfer_update": write(200, async (tx, org, p) => {
      const input = transferUpdateInput(body(p));
      const result = await updateTransfer(tx, org, text(p, "id"), version(p), input);
      // A metadata edit can coexist with draft shipments. Retain the picked counts for GraphQL replays.
      if (!p.graphqlDigest || input.lineItems) return result;
      const picked = await draftedQuantities(tx, org, result.inventoryTransfer.id);
      return { ...result, picked: Object.fromEntries(picked) };
    }),
    "cm.inventory.transfer_ship": (ctx, params) => write(200, (tx, org, p) => shipTransfer(tx, org, text(p, "id"), maybeVersion(p), ctx.requester.display))(ctx, params),
    "cm.inventory.transfer_receive": (ctx, params) => write(200, (tx, org, p) => receiveTransfer(tx, org, text(p, "id"), maybeVersion(p), transferReceiveInput(body(p)), ctx.requester.display))(ctx, params),
    "cm.inventory.transfer_cancel": (ctx, params) => write(200, (tx, org, p) => cancelTransfer(tx, org, text(p, "id"), maybeVersion(p), ctx.requester.display, p.requireNoShipments === true))(ctx, params),
    "cm.inventory.transfer_delete": write(200, (tx, org, p) => deleteTransfer(tx, org, text(p, "id"), version(p), p.requireNoShipments === true)),
    "cm.inventory_shipment.update": write(200, (tx, org, p) => updateShipment(tx, org, text(p, "id"), version(p), shipmentUpdateInput(body(p)))),
    "cm.inventory_shipment.delete": write(200, (tx, org, p) => deleteShipment(tx, org, text(p, "id"), version(p))),
    "cm.inventory_shipment.create_in_transit": (ctx, params) => write(201, async (tx, org, p) => {
      const created = await createShipment(tx, org, text(p, "id"), shipmentCreateInput(body(p)), version(p));
      return shipShipment(tx, org, created.inventoryShipment.id, ctx.requester.display);
    })(ctx, params),
    "cm.inventory_shipment.create": write(201, (tx, org, p) => createShipment(tx, org, text(p, "id"), shipmentCreateInput(body(p)), maybeVersion(p))),
    // Older approvals predate shipment edits. They can only dispatch an untouched draft.
    "cm.inventory_shipment.ship": (ctx, params) => write(200, (tx, org, p) => shipShipment(tx, org, text(p, "id"),
      ctx.requester.display, maybeVersion(p) ?? (typeof p.plannedVersion === "number" ? p.plannedVersion : 1)))(ctx, params),
    "cm.inventory_shipment.receive": (ctx, params) => write(200, (tx, org, p) => receiveShipment(tx, org, text(p, "id"), shipmentReceiveInput(body(p)), ctx.requester.display))(ctx, params),
    "cm.waitlist.remove": write(200, (tx, org, p) => removeWaitlistEntry(tx, org, text(p, "id"))),
  };
}
