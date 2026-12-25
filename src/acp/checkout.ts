// Agentic Commerce Protocol (ACP 2026-04-17, backwards-compatible with 2026-01-30) checkout logic.
// Runs on the shared agent checkout core (src/checkout/agent.ts -> src/checkout/core.ts -> src/cart/cart.ts);
// this file validates ACP shapes, translates ACP totals/line items/fulfillment/payment handlers, and calls delegated payment.
import { lineGid } from "../cart/cart.ts";
import {
  cancelAgentCheckout, completeAgentCheckout, createAgentCheckout, freeFormTooLarge, loadAgentCheckout, quoteMatches, recordQuote, updateAgentCheckout,
} from "../checkout/agent.ts";
import type {
  AgentAddressInput, AgentBuyerInput, AgentCheckoutDeps, AgentCheckoutView, AgentLineInput,
  CompletedAgentCheckout, MissingField, OpenAgentCheckout, ShopLink, StockIssue,
} from "../checkout/agent.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";
import { tagMetadata } from "../checkout/environment.ts";
import type { DirectAddress } from "../checkout/core.ts";
import { gid } from "../format.ts";
import { servesShop } from "../ops/payments-shop.ts";
import { livemodeFor } from "../checkout/config.ts";
import { agentAllowance, OVER_ALLOWANCE_MESSAGE, overAllowance } from "../checkout/agent-allowance.ts";
import { settleDelegatedPayment } from "./delegated-payment.ts";

type Json = Record<string, any>;
const isObject = (v: unknown): v is Json => Boolean(v && typeof v === "object" && !Array.isArray(v));

export const ACP_VERSION = "2026-04-17";
export const ACP_SUPPORTED_VERSIONS = ["2026-01-16", "2026-01-30", "2026-04-17"] as const;
export type AcpVersion = (typeof ACP_SUPPORTED_VERSIONS)[number];

/** `transient`: the answer is not final (a total that moved), so it is not kept against the Idempotency-Key. */
export type AcpResponse = { status: number; body: Json; transient?: boolean };

/** Where in an ACP request a missing field goes: the buyer's email or phone, else the delivery address. */
const acpParamOf = (field: MissingField["field"]): string =>
  field === "buyer.email" ? "$.buyer.email" : field === "buyer.phone_number" ? "$.buyer.phone_number" : "$.fulfillment_details.address";

export function acpError(status: number, type: "invalid_request" | "processing_error" | "service_unavailable", code: string, message: string, extra: Record<string, unknown> = {}): AcpResponse {
  return { status, body: { type, code, message, ...extra } };
}

export function acpDiscovery(publicUrl: string, opts: { delegatedPayment: boolean } = { delegatedPayment: false }) {
  const base = publicUrl.replace(/\/+$/, "");
  return {
    protocol: {
      name: "acp",
      version: ACP_VERSION,
      supported_versions: [...ACP_SUPPORTED_VERSIONS],
      documentation_url: "https://agenticcommerce.dev",
    },
    api_base_url: `${base}/api/acp`,
    transports: ["rest"],
    capabilities: {
      services: opts.delegatedPayment ? ["checkout", "delegate_payment"] : ["checkout"],
      extensions: [],
      intervention_types: [],
      supported_currencies: CHECKOUT_CURRENCIES.map((c) => c.toLowerCase()),
      supported_locales: ["en-US", "en-CA"],
    },
    feeds: {
      json: `${base}/feeds/acp/products.json`,
      jsonl: `${base}/feeds/acp/products.jsonl`,
      csv: `${base}/feeds/acp/products.csv`,
    },
  };
}

const LINK_TYPES: Record<ShopLink["kind"], string> = {
  privacy: "privacy_policy",
  terms_of_service: "terms_of_use",
  refund: "return_policy",
  shipping: "shipping_policy",
};

const presentLinks = (links: ShopLink[]) => links.map((l) => ({ type: LINK_TYPES[l.kind], url: l.url, title: l.title }));

function paymentHandlersFor(deps: AgentCheckoutDeps) {
  if (!deps.checkout.stripe || !servesShop(deps.checkout.paymentsShop, deps.orgId)) return [];
  const livemode = livemodeFor(deps.checkout, deps.orgId);
  return [
    {
      id: "card_tokenized",
      name: "dev.acp.tokenized.card",
      display_name: "Credit Card",
      display_order: 1,
      version: "2026-01-22",
      spec: "https://acp.dev/handlers/tokenized.card",
      requires_delegate_payment: true,
      requires_pci_compliance: false,
      psp: "stripe",
      config_schema: "https://acp.dev/schemas/handlers/tokenized.card/config.json",
      instrument_schemas: ["https://acp.dev/schemas/handlers/tokenized.card/instrument.json"],
      config: {
        merchant_id: deps.orgId,
        psp: "stripe",
        accepted_brands: ["visa", "mastercard", "amex", "discover"],
        accepted_funding_types: ["credit", "debit"],
        // Archway ends a payment that needs a buyer step; it cannot resume the challenge. Advertised again when a resumable challenge exists.
        supports_3ds: false,
        environment: livemode ? "production" : "sandbox",
      },
    },
  ];
}

function presentTotals(subtotalMinor: bigint, itemsDiscountMinor: bigint, orderDiscountMinor: bigint, shippingMinor: bigint | null, taxMinor: bigint, totalMinor: bigint) {
  const afterItemDiscount = subtotalMinor - itemsDiscountMinor;
  const out: { type: string; display_text: string; amount: number }[] = [
    { type: "items_base_amount", display_text: "Items", amount: Number(subtotalMinor) },
  ];
  if (itemsDiscountMinor > 0n) out.push({ type: "items_discount", display_text: "Item discounts", amount: Number(itemsDiscountMinor) });
  out.push({ type: "subtotal", display_text: "Subtotal", amount: Number(afterItemDiscount) });
  if (orderDiscountMinor > 0n) out.push({ type: "discount", display_text: "Discount", amount: Number(orderDiscountMinor) });
  if (shippingMinor !== null) out.push({ type: "fulfillment", display_text: "Shipping", amount: Number(shippingMinor) });
  if (taxMinor > 0n) out.push({ type: "tax", display_text: "Tax", amount: Number(taxMinor) });
  out.push({ type: "total", display_text: "Total", amount: Number(totalMinor) });
  return out;
}

const totalChangedMessage = (): Json => ({
  type: "error", code: "total_changed", content_type: "plain", resolution: "requires_buyer_review",
  content: "The total changed since it was last shown. Review the new total, then complete the checkout again.",
});

function presentOpen(
  deps: AgentCheckoutDeps,
  view: OpenAgentCheckout,
  apiVersion: AcpVersion,
  opts: { extraMessages?: Json[]; forceStatus?: string } = {},
): Json {
  const { snapshot, row } = view;
  const line_items = snapshot.entries.map(({ line, variant }, i) => {
    const priced = snapshot.pricing.lines[i];
    const discount = priced.subtotalMinor - priced.totalMinor;
    const name = `${variant.product.title}${variant.title && variant.title !== "Default Title" ? ` - ${variant.title}` : ""}`;
    const variantGid = gid("ProductVariant", variant.legacyId);
    // Note: optional `available_quantity` is intentionally omitted to preserve Archway's no-stock-leak guarantee.
    return {
      id: lineGid(snapshot.cart.token, line.id),
      item: { id: variantGid, name, unit_amount: Number(priced.unitMinor) },
      quantity: line.quantity,
      name,
      unit_amount: Number(priced.unitMinor),
      ...(variant.sku ? { sku: variant.sku } : {}),
      ...(variant.image ? { images: [variant.image.url] } : {}),
      totals: [
        { type: "items_base_amount", display_text: "Base amount", amount: Number(priced.subtotalMinor) },
        ...(discount > 0n ? [{ type: "items_discount", display_text: "Discount", amount: Number(discount) }] : []),
        { type: "subtotal", display_text: "Subtotal", amount: Number(priced.totalMinor) },
        { type: "total", display_text: "Total", amount: Number(priced.totalMinor) },
      ],
    };
  });

  const messages: Json[] = [
    ...view.warnings.map((w) => ({ type: "warning", code: w.code.toLowerCase(), content_type: "plain", content: w.message })),
    ...view.missing.map((m) => ({
      type: "error",
      code: m.field === "shipping_undeliverable" ? "region_restricted" : "missing",
      content_type: "plain",
      content: m.message,
      resolution: "requires_buyer_input",
      param: acpParamOf(m.field),
    })),
    ...(opts.extraMessages ?? []),
  ];

  const status = opts.forceStatus
    ?? (view.needsEscalation ? "requires_escalation" : view.missing.length ? "not_ready_for_payment" : "ready_for_payment");
  if (view.needsEscalation && !opts.forceStatus) {
    messages.push({
      type: "error",
      code: "intervention_required",
      content_type: "plain",
      content: view.escalationReason ?? "Complete checkout on the store's checkout page.",
      resolution: "requires_buyer_review",
    });
  }

  const lineIds = line_items.map((l) => l.id);
  const fulfillment_options = view.shippingOptions.map((o) => ({
    type: "shipping",
    id: o.id,
    title: o.title,
    totals: [{ type: "total", display_text: o.title, amount: Number(o.amountMinor) }],
  }));
  const selected_fulfillment_options = view.selectedShippingOption
    ? [{ type: "shipping", option_id: view.selectedShippingOption.id, item_ids: lineIds }]
    : [];

  const delivery = snapshot.cart.deliveryAddress;
  const fullName = [row.buyerFirstName ?? delivery?.firstName, row.buyerLastName ?? delivery?.lastName].filter(Boolean).join(" ") || undefined;
  const buyer = snapshot.cart.buyerEmail ? {
    email: snapshot.cart.buyerEmail,
    ...(row.buyerFirstName ? { first_name: row.buyerFirstName } : {}),
    ...(row.buyerLastName ? { last_name: row.buyerLastName } : {}),
    ...(fullName ? { full_name: fullName } : {}),
    ...(row.buyerPhone ?? snapshot.cart.buyerPhone ? { phone_number: row.buyerPhone ?? snapshot.cart.buyerPhone } : {}),
  } : undefined;

  const fulfillment_details = delivery ? {
    ...(fullName ? { name: fullName } : {}),
    ...(snapshot.cart.buyerEmail ? { email: snapshot.cart.buyerEmail } : {}),
    ...(delivery.phone ?? row.buyerPhone ? { phone_number: delivery.phone ?? row.buyerPhone } : {}),
    address: {
      name: [delivery.firstName, delivery.lastName].filter(Boolean).join(" ") || fullName || "",
      line_one: delivery.address1 ?? "",
      ...(delivery.address2 ? { line_two: delivery.address2 } : {}),
      city: delivery.city ?? "",
      state: delivery.provinceCode ?? "",
      country: delivery.countryCode,
      postal_code: delivery.zip ?? "",
      ...(delivery.company ? { company: delivery.company } : {}),
    },
  } : undefined;

  const appliedDiscounts = snapshot.pricing.applications
    .filter((a) => a.applicable && (a.amountMinor > 0n || a.shippingAmountMinor > 0n))
    .map((a) => ({
      id: a.id ?? a.key,
      ...(a.code ? { code: a.code } : {}),
      coupon: { id: a.id ?? a.key, name: a.title },
      amount: Number(a.amountMinor + a.shippingAmountMinor),
      automatic: a.method === "automatic",
    }));

  return {
    id: view.checkoutId,
    protocol: { version: apiVersion },
    status,
    currency: view.currency.toLowerCase(),
    ...(buyer ? { buyer } : {}),
    line_items,
    ...(fulfillment_details ? { fulfillment_details } : {}),
    fulfillment_options,
    ...(selected_fulfillment_options.length ? { selected_fulfillment_options } : {}),
    totals: presentTotals(
      view.subtotalMinor,
      view.itemsDiscountMinor,
      view.orderDiscountMinor,
      view.shippingRequired && view.selectedShippingOption ? view.shippingMinor : null,
      view.taxMinor,
      view.totalMinor,
    ),
    ...(snapshot.cart.discountCodes.length || appliedDiscounts.length ? { discounts: { codes: snapshot.cart.discountCodes, applied: appliedDiscounts } } : {}),
    messages,
    links: presentLinks(view.links),
    capabilities: {
      payment: { handlers: paymentHandlersFor(deps) },
      interventions: { supported: [] },
      extensions: [],
    },
    continue_url: view.continueUrl,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    expires_at: row.expiresAt.toISOString(),
    ...(Object.keys(row.metadata).length ? { metadata: row.metadata } : {}),
  };
}

function presentCompleted(deps: AgentCheckoutDeps, view: CompletedAgentCheckout, apiVersion: AcpVersion): Json {
  const { order, lines, fulfillments: fuls, refunds: refs } = view;
  const fulfilledByLine = new Map<string, number>();
  for (const f of fuls) {
    if (f.row.status === "cancelled" || f.row.status === "failure") continue;
    for (const fl of f.lines) fulfilledByLine.set(fl.orderLineId, (fulfilledByLine.get(fl.orderLineId) ?? 0) + fl.quantity);
  }
  const line_items = lines.map((l) => {
    const gross = l.unitPriceMinor * BigInt(l.quantity);
    const total = gross - l.discountMinor;
    const name = `${l.productTitle}${l.variantTitle && l.variantTitle !== "Default Title" ? ` - ${l.variantTitle}` : ""}`;
    return {
      id: l.id,
      item: { id: l.variantGid ?? l.sku ?? l.id, name, unit_amount: Number(l.unitPriceMinor) },
      quantity: l.quantity,
      name,
      unit_amount: Number(l.unitPriceMinor),
      totals: [
        { type: "items_base_amount", display_text: "Base amount", amount: Number(gross) },
        ...(l.discountMinor > 0n ? [{ type: "items_discount", display_text: "Discount", amount: Number(l.discountMinor) }] : []),
        { type: "subtotal", display_text: "Subtotal", amount: Number(total) },
        { type: "total", display_text: "Total", amount: Number(total) },
      ],
    };
  });
  const itemsDiscount = lines.reduce((sum, l) => sum + l.discountMinor, 0n);
  const orderDiscount = order.discountMinor > itemsDiscount ? order.discountMinor - itemsDiscount : 0n;
  const totals = presentTotals(order.subtotalMinor, itemsDiscount, orderDiscount, order.shippingMethod || order.shippingMinor > 0n ? order.shippingMinor : null, order.taxMinor, order.totalMinor);
  const orderTotals = order.refundedMinor > 0n
    ? [...totals, { type: "amount_refunded", display_text: "Refunded", amount: Number(order.refundedMinor) }]
    : totals;
  const orderStatus = order.status === "cancelled" ? "canceled" : order.fulfillmentStatus === "fulfilled" ? "shipped" : order.financialStatus === "paid" ? "confirmed" : "created";

  return {
    id: view.checkoutId,
    protocol: { version: apiVersion },
    status: "completed",
    currency: order.currency.toLowerCase(),
    buyer: {
      email: order.email,
      ...(view.row.buyerFirstName ? { first_name: view.row.buyerFirstName } : {}),
      ...(view.row.buyerLastName ? { last_name: view.row.buyerLastName } : {}),
      ...(order.phone ? { phone_number: order.phone } : {}),
    },
    line_items,
    fulfillment_options: [],
    totals,
    messages: [],
    links: presentLinks(view.links),
    capabilities: {
      payment: { handlers: paymentHandlersFor(deps) },
      interventions: { supported: [] },
      extensions: [],
    },
    created_at: view.row.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
    order: {
      id: view.orderCapabilityId,
      type: "order",
      checkout_session_id: view.checkoutId,
      order_number: `#${order.number}`,
      status: orderStatus,
      permalink_url: view.orderPermalinkUrl,
      line_items: lines.map((l) => ({
        id: l.id,
        item: { id: l.variantGid ?? l.sku ?? l.id, name: l.productTitle, unit_amount: Number(l.unitPriceMinor) },
        quantity: { total: order.status === "cancelled" ? 0 : (l.editedQuantity ?? l.quantity), fulfilled: fulfilledByLine.get(l.id) ?? 0 },
      })),
      fulfillments: fuls.map((f) => ({
        id: f.row.id,
        status: f.row.status,
        ...(f.row.trackingNumber ? { tracking_number: f.row.trackingNumber } : {}),
        ...(f.row.trackingUrl ? { tracking_url: f.row.trackingUrl } : {}),
      })),
      adjustments: refs.map((r) => ({
        id: r.id,
        type: "refund",
        amount: Number(r.amountMinor),
        status: r.status === "succeeded" ? "completed" : r.status,
        occurred_at: r.createdAt.toISOString(),
      })),
      totals: orderTotals,
    },
  };
}

function presentCanceled(deps: AgentCheckoutDeps, view: Extract<AgentCheckoutView, { state: "canceled" }>, apiVersion: AcpVersion): Json {
  const snap = view.snapshot ?? {};
  return {
    id: view.checkoutId,
    protocol: { version: apiVersion },
    status: "canceled",
    currency: typeof snap.currency === "string" ? snap.currency : "cad",
    line_items: Array.isArray(snap.line_items) ? snap.line_items : [],
    fulfillment_options: [],
    totals: Array.isArray(snap.totals) ? snap.totals : presentTotals(0n, 0n, 0n, null, 0n, 0n),
    messages: [{ type: "info", content_type: "plain", content: "Checkout session canceled." }],
    links: presentLinks(view.links),
    capabilities: {
      payment: { handlers: paymentHandlersFor(deps) },
      interventions: { supported: [] },
      extensions: [],
    },
    created_at: view.row.createdAt.toISOString(),
    updated_at: view.row.updatedAt.toISOString(),
  };
}

function presentView(deps: AgentCheckoutDeps, view: AgentCheckoutView, apiVersion: AcpVersion): Json {
  if (view.state === "completed") return presentCompleted(deps, view, apiVersion);
  if (view.state === "canceled") return presentCanceled(deps, view, apiVersion);
  return presentOpen(deps, view, apiVersion);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseAcpAddress(raw: unknown): AgentAddressInput | null | { error: AcpResponse } {
  if (raw === null) return null;
  if (!isObject(raw)) return { error: acpError(400, "invalid_request", "invalid", "address must be an object.", { param: "$.fulfillment_details.address" }) };
  const country = typeof raw.country === "string" ? raw.country.trim().toUpperCase() : "";
  if (!/^[A-Z]{2}$/.test(country)) {
    return { error: acpError(400, "invalid_request", "invalid", "address.country must be a 2-letter ISO country code.", { param: "$.fulfillment_details.address.country" }) };
  }
  return {
    country,
    name: typeof raw.name === "string" ? raw.name : null,
    line1: typeof raw.line_one === "string" ? raw.line_one : typeof raw.line1 === "string" ? raw.line1 : null,
    line2: typeof raw.line_two === "string" ? raw.line_two : typeof raw.line2 === "string" ? raw.line2 : null,
    city: typeof raw.city === "string" ? raw.city : null,
    province: typeof raw.state === "string" ? raw.state : null,
    postalCode: typeof raw.postal_code === "string" ? raw.postal_code : null,
    company: typeof raw.company === "string" ? raw.company : null,
  };
}

function parseAcpLines(body: Json, required: boolean): AgentLineInput[] | undefined | { error: AcpResponse } {
  // ACP 2026-04-17 uses `line_items` (and accidentally dropped `quantity` from `Item`); 2026-01-16/examples use `items: [{ id, quantity }]`.
  // Accept both cleanly and default `quantity` to 1 when omitted.
  const raw = body.line_items ?? body.items;
  if (raw === undefined) {
    return required
      ? { error: acpError(400, "invalid_request", "missing", "line_items (or items) is required.", { param: "$.line_items" }) }
      : undefined;
  }
  if (!Array.isArray(raw) || (required && raw.length === 0)) {
    return { error: acpError(400, "invalid_request", "invalid", "line_items must be a non-empty array.", { param: "$.line_items" }) };
  }
  if (raw.length > 250) {
    return { error: acpError(400, "invalid_request", "maximum_exceeded", "line_items may hold at most 250 items.", { param: "$.line_items" }) };
  }
  const out: AgentLineInput[] = [];
  for (const [i, entry] of raw.entries()) {
    if (!isObject(entry)) return { error: acpError(400, "invalid_request", "invalid", `line_items[${i}] must be an object.`, { param: `$.line_items[${i}]` }) };
    const itemId = typeof entry.id === "string" && entry.id.trim()
      ? entry.id.trim()
      : isObject(entry.item) && typeof entry.item.id === "string" && entry.item.id.trim()
        ? entry.item.id.trim()
        : null;
    if (!itemId) return { error: acpError(400, "invalid_request", "missing", `line_items[${i}].id is required.`, { param: `$.line_items[${i}].id` }) };
    const qty = entry.quantity === undefined ? 1 : entry.quantity;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1) {
      return { error: acpError(400, "invalid_request", "invalid", `line_items[${i}].quantity must be a whole number >= 1.`, { param: `$.line_items[${i}].quantity` }) };
    }
    out.push({ itemId, quantity: qty });
  }
  return out;
}

function parseAcpBuyer(body: Json): AgentBuyerInput | undefined | { error: AcpResponse } {
  const b = body.buyer;
  if (b === undefined) return undefined;
  if (!isObject(b)) return { error: acpError(400, "invalid_request", "invalid", "buyer must be an object.", { param: "$.buyer" }) };
  if (b.email !== undefined && (typeof b.email !== "string" || b.email.length > 254 || !EMAIL.test(b.email))) {
    return { error: acpError(400, "invalid_request", "invalid", "buyer.email must be a valid email address.", { param: "$.buyer.email" }) };
  }
  const parts = typeof b.full_name === "string" ? b.full_name.trim().split(/\s+/).filter(Boolean) : [];
  return {
    ...(b.email !== undefined ? { email: b.email } : {}),
    ...(typeof b.first_name === "string" ? { firstName: b.first_name } : parts.length ? { firstName: parts[0] } : {}),
    ...(typeof b.last_name === "string" ? { lastName: b.last_name } : parts.length > 1 ? { lastName: parts.slice(1).join(" ") } : {}),
    ...(typeof b.phone_number === "string" ? { phone: b.phone_number } : {}),
  };
}

function parseSelectedOptionId(body: Json): string | null | undefined {
  const list = body.selected_fulfillment_options;
  if (!Array.isArray(list) || !list.length) return undefined;
  const first = list[0];
  if (!isObject(first)) return undefined;
  if (typeof first.option_id === "string") return first.option_id;
  if (isObject(first.shipping) && typeof first.shipping.option_id === "string") return first.shipping.option_id;
  return undefined;
}

function parseDiscountCodes(body: Json): string[] | undefined | { error: AcpResponse } {
  const raw = body.discounts?.codes ?? body.coupons;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 250 || raw.some((c: unknown) => typeof c !== "string" || !c.trim())) {
    return { error: acpError(400, "invalid_request", "invalid", "discounts.codes must be an array of non-empty strings.", { param: "$.discounts.codes" }) };
  }
  return raw;
}

function stockIssueError(issues: StockIssue[]): AcpResponse {
  const first = issues[0];
  const code = first.code === "out_of_stock" ? "out_of_stock" : first.code === "quantity_unavailable" ? "quantity_exceeded" : "invalid";
  return acpError(400, "invalid_request", code, first.content, { param: `$.line_items[${first.index}]` });
}

function extractHttpsProfile(headerProfile: string | undefined, metadata: unknown): string | null {
  const candidate = headerProfile ?? (isObject(metadata) && typeof metadata.agent_profile_url === "string" ? metadata.agent_profile_url : undefined);
  if (!candidate) return null;
  try {
    return new URL(candidate).protocol === "https:" ? candidate : null;
  } catch {
    return null;
  }
}

export async function createAcpCheckout(
  deps: AgentCheckoutDeps,
  body: unknown,
  meta: { apiVersion: AcpVersion; agentProfileHeader?: string },
): Promise<AcpResponse> {
  if (!isObject(body)) return acpError(400, "invalid_request", "invalid", "Request body must be a JSON object.");
  const lines = parseAcpLines(body, true);
  if (lines && "error" in lines) return lines.error;
  const buyer = parseAcpBuyer(body);
  if (buyer && "error" in buyer) return buyer.error;
  const discountCodes = parseDiscountCodes(body);
  if (discountCodes && "error" in discountCodes) return discountCodes.error;

  let address: AgentAddressInput | null | undefined;
  if (isObject(body.fulfillment_details) && "address" in body.fulfillment_details) {
    const parsedAddr = parseAcpAddress(body.fulfillment_details.address);
    if (parsedAddr && "error" in parsedAddr) return parsedAddr.error;
    address = parsedAddr;
    if (address && typeof body.fulfillment_details.name === "string" && !address.name) address.name = body.fulfillment_details.name;
    if (address && typeof body.fulfillment_details.phone_number === "string" && !address.phone) address.phone = body.fulfillment_details.phone_number;
  }
  const mergedBuyer: AgentBuyerInput | undefined = buyer || (isObject(body.fulfillment_details) && typeof body.fulfillment_details.email === "string")
    ? { ...(buyer ?? {}), ...(buyer?.email === undefined && isObject(body.fulfillment_details) && typeof body.fulfillment_details.email === "string" ? { email: body.fulfillment_details.email } : {}) }
    : undefined;
  const note = typeof body.order_notes === "string" ? body.order_notes.slice(0, 5000) : undefined;
  const metadata = isObject(body.metadata) ? body.metadata : undefined;
  const tooLarge = freeFormTooLarge("metadata", metadata);
  if (tooLarge) return acpError(400, "invalid_request", "invalid", tooLarge, { param: "$.metadata" });
  const agentProfileUrl = extractHttpsProfile(meta.agentProfileHeader, metadata);

  const made = await createAgentCheckout(deps, {
    protocol: "acp",
    agentProfileUrl,
    lines,
    buyer: mergedBuyer,
    address,
    discountCodes,
    selectedShippingOptionId: parseSelectedOptionId(body),
    note,
    metadata,
  });

  if (made.kind === "stock_issues") return stockIssueError(made.issues);
  if (made.kind === "invalid_items") return acpError(400, "invalid_request", "invalid", made.message, { param: "$.line_items" });
  if (made.kind === "user_errors") return acpError(400, "invalid_request", "invalid", made.errors[0]?.message ?? "Invalid checkout request.");
  if (made.kind !== "ok") return acpError(400, "invalid_request", "invalid", "Checkout could not be created.");
  return { status: 201, body: presentOpen(deps, made.view, meta.apiVersion) };
}

export async function getAcpCheckout(deps: AgentCheckoutDeps, id: string, apiVersion: AcpVersion): Promise<AcpResponse> {
  const view = await loadAgentCheckout(deps, id, "acp", { record: true });
  if (!view) return acpError(404, "invalid_request", "not_found", "Checkout session not found.");
  return { status: 200, body: presentView(deps, view, apiVersion) };
}

export async function updateAcpCheckout(deps: AgentCheckoutDeps, id: string, body: unknown, apiVersion: AcpVersion): Promise<AcpResponse> {
  if (!isObject(body)) return acpError(400, "invalid_request", "invalid", "Request body must be a JSON object.");
  const current = await loadAgentCheckout(deps, id, "acp");
  if (!current) return acpError(404, "invalid_request", "not_found", "Checkout session not found.");
  if (current.state === "completed" || current.state === "canceled") {
    return acpError(409, "invalid_request", "conflict", `Checkout session is already ${current.state} and cannot be updated.`);
  }

  const lines = parseAcpLines(body, false);
  if (lines && "error" in lines) return lines.error;
  const buyer = parseAcpBuyer(body);
  if (buyer && "error" in buyer) return buyer.error;
  const discountCodes = parseDiscountCodes(body);
  if (discountCodes && "error" in discountCodes) return discountCodes.error;

  let address: AgentAddressInput | null | undefined;
  if (isObject(body.fulfillment_details) && "address" in body.fulfillment_details) {
    const parsedAddr = parseAcpAddress(body.fulfillment_details.address);
    if (parsedAddr && "error" in parsedAddr) return parsedAddr.error;
    address = parsedAddr;
    if (address && typeof body.fulfillment_details.name === "string" && !address.name) address.name = body.fulfillment_details.name;
    if (address && typeof body.fulfillment_details.phone_number === "string" && !address.phone) address.phone = body.fulfillment_details.phone_number;
  }
  const mergedBuyer: AgentBuyerInput | undefined = buyer || (isObject(body.fulfillment_details) && typeof body.fulfillment_details.email === "string")
    ? { ...(buyer ?? {}), ...(buyer?.email === undefined && isObject(body.fulfillment_details) && typeof body.fulfillment_details.email === "string" ? { email: body.fulfillment_details.email } : {}) }
    : undefined;
  const note = typeof body.order_notes === "string" ? body.order_notes.slice(0, 5000) : undefined;

  const updated = await updateAgentCheckout(deps, current, {
    lines,
    buyer: mergedBuyer,
    address,
    discountCodes,
    selectedShippingOptionId: parseSelectedOptionId(body),
    note,
  });
  if (updated.kind === "stock_issues") return stockIssueError(updated.issues);
  if (updated.kind === "user_errors") return acpError(400, "invalid_request", "invalid", updated.errors[0]?.message ?? "Checkout update failed.");
  if (updated.kind !== "ok") return acpError(400, "invalid_request", "invalid", "Checkout update failed.");
  return { status: 200, body: presentOpen(deps, updated.view, apiVersion) };
}

function parseAcpBillingAddress(raw: unknown): DirectAddress | null {
  if (!isObject(raw)) return null;
  return {
    name: typeof raw.name === "string" ? raw.name : null,
    line1: typeof raw.line_one === "string" ? raw.line_one : typeof raw.line1 === "string" ? raw.line1 : null,
    line2: typeof raw.line_two === "string" ? raw.line_two : typeof raw.line2 === "string" ? raw.line2 : null,
    city: typeof raw.city === "string" ? raw.city : null,
    state: typeof raw.state === "string" ? raw.state : null,
    postalCode: typeof raw.postal_code === "string" ? raw.postal_code : null,
    country: typeof raw.country === "string" ? raw.country.toUpperCase() : null,
  };
}

function extractAcpPaymentToken(paymentData: unknown): { token: string; billingAddress: DirectAddress | null } | { error: AcpResponse } {
  if (!isObject(paymentData)) {
    return { error: acpError(400, "invalid_request", "missing", "payment_data is required.", { param: "$.payment_data" }) };
  }
  const billingAddress = parseAcpBillingAddress(paymentData.billing_address);
  // 2026-04-17 / 2026-01-30: payment_data.instrument.credential.token
  const modernToken = isObject(paymentData.instrument) && isObject(paymentData.instrument.credential) && typeof paymentData.instrument.credential.token === "string"
    ? paymentData.instrument.credential.token.trim()
    : null;
  if (modernToken) {
    if (paymentData.handler_id !== undefined && paymentData.handler_id !== "card_tokenized") {
      return { error: acpError(400, "invalid_request", "invalid", `Unsupported handler_id ${JSON.stringify(paymentData.handler_id)}.`, { param: "$.payment_data.handler_id" }) };
    }
    return { token: modernToken, billingAddress };
  }
  // Legacy 2025-09-29 / 2026-01-16 compatibility: payment_data.token
  if (typeof paymentData.token === "string" && paymentData.token.trim()) {
    return { token: paymentData.token.trim(), billingAddress };
  }
  return { error: acpError(400, "invalid_request", "missing", "payment_data.instrument.credential.token (or payment_data.token) is required.", { param: "$.payment_data.instrument.credential.token" }) };
}

export async function completeAcpCheckout(
  deps: AgentCheckoutDeps,
  id: string,
  body: unknown,
  meta: { apiVersion: AcpVersion; idempotencyKey: string },
): Promise<AcpResponse> {
  if (!isObject(body)) return acpError(400, "invalid_request", "invalid", "Request body must be a JSON object.");
  const current = await loadAgentCheckout(deps, id, "acp");
  if (!current) return acpError(404, "invalid_request", "not_found", "Checkout session not found.");
  if (current.state === "completed") return { status: 200, body: presentCompleted(deps, current, meta.apiVersion) };
  if (current.state === "canceled") return acpError(409, "invalid_request", "conflict", "Canceled checkout session cannot be completed.");

  // The agent completes only the total it was shown. If the price moved since (a tax quote, a browser edit), show it again first.
  if (!quoteMatches(current)) {
    return { status: 200, transient: true, body: presentOpen(deps, await recordQuote(deps, current), meta.apiVersion, { extraMessages: [totalChangedMessage()] }) };
  }

  let active = current;
  const buyer = parseAcpBuyer(body);
  if (buyer && "error" in buyer) return buyer.error;
  const note = typeof body.order_notes === "string" ? body.order_notes.slice(0, 5000) : undefined;
  if (buyer || note !== undefined) {
    const u = await updateAgentCheckout(deps, current, { buyer, note }, { record: "if_unchanged" });
    if (u.kind !== "ok") return acpError(400, "invalid_request", "invalid", "Could not apply buyer details.");
    active = u.view;
  }

  if (active.missing.length) {
    return acpError(400, "invalid_request", "missing", active.missing[0].message, {
      param: acpParamOf(active.missing[0].field),
    });
  }

  if (active.needsEscalation) {
    return { status: 200, body: presentOpen(deps, active, meta.apiVersion) };
  }

  // Settings > Agentic commerce > Agent allowances: an order over the cap is the buyer's to finish, never an agent's.
  if (overAllowance(active.totalMinor, active.currency, await agentAllowance(deps.db, deps.orgId))) {
    return { ...acpError(403, "invalid_request", "agent_allowance_exceeded", OVER_ALLOWANCE_MESSAGE), transient: true };
  }

  let extracted: { token: string; billingAddress: DirectAddress | null } | null = null;
  if (active.totalMinor > 0n) {
    const parsed = extractAcpPaymentToken(body.payment_data);
    if ("error" in parsed) return parsed.error;
    extracted = parsed;
  }

  const completed = await completeAgentCheckout(deps, active, {
    idempotencyKey: meta.idempotencyKey,
    payment: null,
    billingAddress: extracted?.billingAddress ?? null,
    charge: extracted
      ? async ({ checkout, amountMinor, currency, idempotencyKey, attemptId }) => {
        if (!deps.checkout.stripe) {
          return { id: "", status: "failed", amount: Number(amountMinor), amountReceived: 0, currency: currency.toLowerCase(), chargeId: null, clientSecret: null, declineCode: "service_unavailable", errorMessage: "Payments are not configured.", local: true };
        }
        const delivery = active.snapshot.cart.deliveryAddress;
        const name = [active.row.buyerFirstName ?? delivery?.firstName, active.row.buyerLastName ?? delivery?.lastName].filter(Boolean).join(" ") || active.snapshot.cart.buyerEmail!;
        return settleDelegatedPayment(deps.db, deps.orgId, {
          token: extracted!.token,
          checkoutSessionId: active.checkoutId,
          attemptId,
          amountMinor,
          currency,
          idempotencyKey,
          receiptEmail: active.snapshot.cart.buyerEmail!,
          metadata: { org_id: deps.orgId, checkout_id: checkout.checkoutId, attempt_id: attemptId, agent_source: "acp", ...tagMetadata(deps.checkout.tag) },
          shipping: delivery?.address1 && delivery.countryCode ? {
            name,
            address: {
              line1: delivery.address1,
              ...(delivery.address2 ? { line2: delivery.address2 } : {}),
              ...(delivery.city ? { city: delivery.city } : {}),
              ...(delivery.provinceCode ? { state: delivery.provinceCode } : {}),
              ...(delivery.zip ? { postal_code: delivery.zip } : {}),
              country: delivery.countryCode,
            },
          } : undefined,
          stripe: deps.checkout.stripe,
          testVault: Boolean(deps.checkout.acpTestVault) && !livemodeFor(deps.checkout, deps.orgId),
          livemode: livemodeFor(deps.checkout, deps.orgId),
        });
      }
      : undefined,
  });

  if (completed.kind === "completed") {
    return { status: 200, body: presentCompleted(deps, completed.view, meta.apiVersion) };
  }

  const { outcome } = completed;
  if (outcome.kind === "not_configured") {
    return acpError(503, "service_unavailable", "payments_unavailable", "Payments are not configured on this server.");
  }
  if (outcome.kind === "total_changed") {
    const fresh = await loadAgentCheckout(deps, id, "acp", { record: true });
    return { status: 200, transient: true, body: presentOpen(deps, fresh?.state === "open" ? fresh : active, meta.apiVersion, { extraMessages: [totalChangedMessage()] }) };
  }
  if (outcome.kind === "payment_pending") {
    return acpError(503, "service_unavailable", "payment_pending", outcome.message, { retry_after_seconds: 5 });
  }
  if (outcome.kind === "payment_failed") {
    if (outcome.requiresAction) {
      return {
        status: 200,
        body: presentOpen(deps, active, meta.apiVersion, {
          forceStatus: "requires_escalation",
          extraMessages: [{ type: "error", code: "requires_3ds", content_type: "plain", content: outcome.message, resolution: "requires_buyer_review" }],
        }),
      };
    }
    return {
      status: 400,
      body: {
        type: "invalid_request",
        code: "payment_declined",
        message: outcome.message,
        param: "$.payment_data",
      },
    };
  }
  if (outcome.kind === "refused") {
    const status = outcome.reason === "payment_provider" ? 502 : outcome.reason === "payments_unavailable" ? 503 : 409;
    const type = status >= 500 ? "service_unavailable" : "invalid_request";
    return acpError(status, type, outcome.reason, outcome.message);
  }
  return acpError(409, "invalid_request", "conflict", "Checkout session is already paid.");
}

export async function cancelAcpCheckout(deps: AgentCheckoutDeps, id: string, apiVersion: AcpVersion): Promise<AcpResponse> {
  const current = await loadAgentCheckout(deps, id, "acp");
  if (!current) return acpError(404, "invalid_request", "not_found", "Checkout session not found.");
  if (current.state === "completed" || current.state === "canceled") {
    return acpError(405, "invalid_request", "session_not_cancelable", `Checkout session is already ${current.state} and cannot be canceled.`);
  }
  const pre = presentOpen(deps, current, apiVersion);
  const canceled = await cancelAgentCheckout(deps, current, { currency: pre.currency, line_items: pre.line_items, totals: pre.totals });
  if (canceled.kind === "payment_in_progress") {
    return { ...acpError(409, "invalid_request", "payment_in_progress", "A payment on this checkout session is in progress, so it cannot be canceled. Get the session to see how it ended."), transient: true };
  }
  if (canceled.kind === "provider_unavailable") {
    return acpError(503, "service_unavailable", "provider_unavailable", "The payment provider could not confirm the session is closed. Try again in a moment.");
  }
  return { status: 200, body: presentCanceled(deps, canceled.view, apiVersion) };
}
