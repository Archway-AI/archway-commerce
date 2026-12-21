// Tags, the note and the shipping address of an order (cm.order.update). The note is the order's own free text; tags are Shopify's: a short list of words.
// `tags` replaces the list; `addTags` and `removeTags` change it by name and cannot race another writer, which is why they exist.
//
// The shipping address changes before the order has shipped in full (a partly shipped order sends the rest to the new address; the parts already shipped
// went where they went). It changes the address and nothing else: the tax and shipping the order was charged stay as they were. A timeline entry by the
// person who changed it records the change, and says so when the new address is in another region than the one the order was charged for.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { UserError, WriteError } from "../admin/input.ts";
import { provinceCodeOf, sameProvince } from "../checkout/address-format.ts";
import { validateAddress } from "../customer/addresses.ts";
import type { Tx } from "../db/client.ts";
import { customers, orderComments, orders, shops, subscriptionContracts } from "../db/schema.ts";
import { ADDRESS_KEYS, mailingAddressFromInput } from "./address.ts";
import type { MailingAddress } from "./address.ts";
import { addTags, lockOrder, obj, optStr, orderPayload, queueEvent, refuseNewControlTags, tagList } from "./common.ts";
import type { OrderRow } from "./common.ts";

/** Ends every order-status link already sent for this order (L1): raises the epoch the links are signed with. */
export async function revokeStatusLinks(tx: Tx, orgId: string, ref: string, now: Date): Promise<OrderRow> {
  const order = await lockOrder(tx, orgId, ref);
  const [after] = await tx.update(orders).set({ statusLinkEpoch: sql`${orders.statusLinkEpoch} + 1`, updatedAt: now }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  await queueEvent(tx, orgId, "orders/status_links_revoked", { id: Number(after.legacyId), number: after.number });
  return after;
}

export type UpdateOrderInput = { note?: string | null; tags?: string[]; addTags?: string[]; removeTags?: string[]; shippingAddress?: MailingAddress };

/** validateAddress names the fields as a customer's saved address does; an order's address takes them as Shopify's MailingAddressInput names them. */
const INPUT_FIELD: Record<string, string> = { zoneCode: "provinceCode", phoneNumber: "phone" };

/** The address staff give an order to ship to: Shopify's MailingAddressInput, held to the rules a customer's saved address is held to (customer/addresses.ts). */
export function shippingAddressInput(value: unknown): MailingAddress {
  const address = mailingAddressFromInput(value, "shippingAddress");
  if (!address) throw new UserError(400, "shippingAddress must hold an address: an order's shipping address cannot be removed", { field: "shippingAddress" });
  const errors = validateAddress({
    address1: address.address1, address2: address.address2, city: address.city, company: address.company, countryCode: address.countryCode,
    firstName: address.firstName, lastName: address.lastName, phoneNumber: address.phone, zip: address.zip, zoneCode: address.provinceCode,
  }, { requireZone: true });
  if (errors.length) {
    throw new WriteError(400, errors.map((e) => e.message).join("; "),
      errors.map((e) => ({ field: ["shippingAddress", ...e.field.slice(1).map((f) => INPUT_FIELD[f] ?? f)], message: e.message, code: e.code })));
  }
  return address;
}

export function updateOrderInput(raw: unknown): UpdateOrderInput {
  const input = obj(raw, "body");
  const out: UpdateOrderInput = {};
  if (input.note !== undefined) out.note = optStr(input.note, "note", 5000);
  // A full list may keep a stored tag with a control character (updateOrder checks the ones it adds); a tag to remove adds nothing.
  if (input.tags !== undefined) out.tags = tagList(input.tags, "tags", { control: false });
  if (input.addTags !== undefined) out.addTags = tagList(input.addTags, "addTags");
  if (input.removeTags !== undefined) out.removeTags = tagList(input.removeTags, "removeTags", { control: false });
  if (input.shippingAddress !== undefined) out.shippingAddress = shippingAddressInput(input.shippingAddress);
  if (out.tags && (out.addTags || out.removeTags)) throw new WriteError(400, "give tags, or addTags and removeTags, not both");
  if (!("note" in out) && !out.tags && !out.addTags && !out.removeTags && !out.shippingAddress) throw new WriteError(400, "give note, tags, addTags, removeTags or shippingAddress");
  return out;
}

/** The province or state an address gives: its code, else its name. */
const provinceOf = (a: MailingAddress) => a.provinceCode ?? a.province;
/**
 * Where tax and shipping are worked out for: the country, the province (by its code, so "Ontario" and "ON" are one: src/checkout/address-format.ts) and
 * the postal code. Two addresses in one region are taxed and shipped alike.
 */
const region = (a: MailingAddress | null) => a
  ? [a.countryCode, provinceCodeOf(a.countryCode, provinceOf(a)) ?? provinceOf(a), a.zip?.replace(/\s+/g, "")].map((v) => v?.toUpperCase() ?? "").join("|") : null;
/** Field by field: a stored address comes back from jsonb with its keys in another order. */
const sameAddress = (a: MailingAddress | null, b: MailingAddress | null) => a === b || (!!a && !!b && ADDRESS_KEYS.every((k) => (a[k] ?? null) === (b[k] ?? null)));

/** A contract in one of these states renews nothing more (a failed one can still be paid and go on: src/subscriptions/contracts.ts). */
const ENDED: ("cancelled" | "expired")[] = ["cancelled", "expired"];

/**
 * Refuses a new shipping address for an order that will ship nothing more, one that ships to no address, and the first order of a subscription
 * that can still renew. Checkout contracts inherit this address until a subscription draft sets their own destination.
 */
async function refuseAddressChange(tx: Tx, orgId: string, order: OrderRow): Promise<void> {
  const n = order.number;
  if (order.status === "cancelled") throw new WriteError(409, `order #${n} is cancelled: its shipping address cannot change`);
  if (order.fulfillmentStatus === "fulfilled") throw new WriteError(409, `order #${n} has shipped in full: its shipping address cannot change`);
  const kind = (order.shippingMethod as { kind?: string } | null)?.kind;
  if (kind === "pickup") throw new WriteError(409, `order #${n} is picked up: it has no shipping address to change`);
  if (kind === "local_delivery") throw new WriteError(409, `order #${n} is a local delivery: its address was checked against the delivery zone and cannot change here`);
  if (!order.shippingAddress) throw new WriteError(409, `order #${n} has no shipping address: one cannot be added after the order was placed`);
  const [running] = await tx.select({ id: subscriptionContracts.id }).from(subscriptionContracts)
    .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.originOrderId, order.id), notInArray(subscriptionContracts.status, ENDED))).limit(1);
  if (running) {
    throw new WriteError(409, `order #${n} started a subscription that is still running: change future deliveries through a subscription draft instead of editing this order`);
  }
}

/**
 * Whether two addresses are in one tax region: one country, and one province or state where both give one that can be read (sameProvince: a code and a
 * name of one province are the same). A province that cannot be read is no difference, so a naming difference never refuses an edit.
 */
const sameTaxRegion = (a: MailingAddress, b: MailingAddress) =>
  (a.countryCode ?? "").trim().toUpperCase() === (b.countryCode ?? "").trim().toUpperCase() && sameProvince(a.countryCode, provinceOf(a), provinceOf(b));

/**
 * Refuses a new shipping address in another country or province or state for a renewal order that Stripe Tax taxed. Stripe taxes a subscription where
 * its Stripe customer is, and that customer is shared by every contract and checkout of the person, so a contract is only made where its address is in
 * that customer's region (src/subscriptions/drafts.ts refuseTaxedElsewhere); each renewal ships to that address. A renewal moved out of the region would
 * ship where it was not taxed. A contract uses Stripe Tax when drafts.ts checkNewContract (and the checkout) make it so: a Stripe Tax shop and a customer
 * who is not tax-exempt. A renewal order is one that createRecurringOrder made: it carries the contract's id and is not the contract's first order (that
 * order is the checkout's, and carries the id too: contract-create.ts). Once the contract has ended its renewals are ordinary orders, as its first order
 * is. Any other order, and an edit within the region, is not refused here.
 */
async function refuseTaxRegionChange(tx: Tx, orgId: string, order: OrderRow, address: MailingAddress): Promise<void> {
  if (!order.subscriptionContractId) return;
  const [shop] = await tx.select({ taxMode: shops.taxMode }).from(shops).where(eq(shops.orgId, orgId));
  if (shop?.taxMode !== "stripe_tax") return;
  const [contract] = await tx.select({ originOrderId: subscriptionContracts.originOrderId, status: subscriptionContracts.status, taxExempt: customers.taxExempt })
    .from(subscriptionContracts).innerJoin(customers, and(eq(customers.orgId, subscriptionContracts.orgId), eq(customers.id, subscriptionContracts.customerId)))
    .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, order.subscriptionContractId)));
  if (!contract || contract.taxExempt || contract.originOrderId === order.id || ENDED.some((s) => s === contract.status)) return;
  // A later contract edit changes future deliveries only. This renewal carries its own tax region.
  const taxedAt = order.shippingAddress;
  if (!taxedAt || sameTaxRegion(taxedAt, address)) return;
  const place = (a: MailingAddress) => [a.provinceCode ?? a.province, a.countryCode].filter(Boolean).join(", ");
  throw new WriteError(409, `order #${order.number} was billed by Stripe Tax in ${place(taxedAt)}: `
    + `it cannot ship to another country or province or state (${place(address)}). An address in ${place(taxedAt)} can be given`);
}

/** `by`: who asked (the requester's name), the author of the timeline entry a new shipping address writes. */
export async function updateOrder(tx: Tx, orgId: string, ref: string, expectedVersion: number | null, input: UpdateOrderInput, now: Date, by: string): Promise<OrderRow> {
  const order = await lockOrder(tx, orgId, ref);
  if (expectedVersion !== null && order.version !== expectedVersion) throw new WriteError(409, `Version conflict. The current version is ${order.version}`);
  let tags = order.tags;
  if (input.tags) { refuseNewControlTags(input.tags, order.tags, "tags"); tags = input.tags; }
  if (input.removeTags) { const gone = new Set(input.removeTags.map((t) => t.toLowerCase())); tags = tags.filter((t) => !gone.has(t.toLowerCase())); }
  if (input.addTags) tags = addTags(tags, input.addTags, "tags");
  const note = "note" in input ? input.note ?? null : order.note;
  const moved = input.shippingAddress !== undefined && !sameAddress(input.shippingAddress, order.shippingAddress);
  if (moved) {
    if (order.landedCostMode === "ddp") {
      const next = input.shippingAddress!;
      const original = region(order.shippingAddress);
      if (region(next) !== original || (next.province && region({ ...next, provinceCode: null }) !== original)) {
        throw new WriteError(409, "A DDP order cannot change destination country, province or postal code without recalculating landed cost");
      }
    }
    await refuseAddressChange(tx, orgId, order);
    await refuseTaxRegionChange(tx, orgId, order, input.shippingAddress!);
  }
  const shippingAddress = moved ? input.shippingAddress! : order.shippingAddress;
  if (note === order.note && tags.join("\0") === order.tags.join("\0") && !moved) return order; // nothing changed: no new version, no event
  const [after] = await tx.update(orders).set({ tags, note, shippingAddress, updatedAt: now, version: sql`${orders.version} + 1` }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  if (moved) {
    const message = region(shippingAddress) === region(order.shippingAddress) ? "Changed the shipping address."
      : "Changed the shipping address to another region. Tax and shipping were charged for the old address and were not worked out again.";
    await tx.insert(orderComments).values({ orgId, id: randomUUIDv7(), orderId: order.id, author: by, message, createdAt: now });
  }
  await queueEvent(tx, orgId, "orders/updated", orderPayload(after));
  return after;
}
