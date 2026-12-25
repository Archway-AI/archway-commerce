// Checkout and Order MCP over UCP 2026-08-25: create_checkout, get_checkout, update_checkout, complete_checkout, cancel_checkout, and get_order.
// Runs on the shared agent checkout core (src/checkout/agent.ts -> src/checkout/core.ts -> src/cart/cart.ts); this file validates UCP inputs
// and translates UCP 2026-08-25 payloads, payment instruments, fulfillment groups, and order shapes.
import { lineGid } from "../cart/cart.ts";
import {
  agentSessionRef, cancelAgentCheckout, completeAgentCheckout, createAgentCheckout, freeFormTooLarge, loadAgentCheckout, loadAgentOrder,
  ownsAgentCheckout, parseAgentCheckoutId, quoteMatches, recordQuote, updateAgentCheckout, withAgentIdempotency,
} from "../checkout/agent.ts";
import type {
  AgentAddressInput, AgentBuyerInput, AgentCheckoutDeps, AgentCheckoutView, AgentLineInput,
  CompletedAgentCheckout, OpenAgentCheckout, ShopLink, StockIssue,
} from "../checkout/agent.ts";
import type { DirectAddress, DirectPaymentCharge } from "../checkout/core.ts";
import { ucpCartOrigins } from "../db/schema.ts";
import { gid } from "../format.ts";
import { luhn } from "../ops/log.ts";
import { servesShop } from "../ops/payments-shop.ts";
import { livemodeFor } from "../checkout/config.ts";
import { agentAllowance, OVER_ALLOWANCE_MESSAGE, overAllowance } from "../checkout/agent-allowance.ts";
import { paymentsFor } from "../shop/payments.ts";
import type { Caller } from "./auth.ts";
import { InvalidParams } from "./catalog.ts";
import { CAP, errorResult, notFound, paymentHandlersFor, STRIPE_HANDLER_ID, ucp, ucpCheckout } from "./envelope.ts";
import type { Message, UcpPaymentHandlers } from "./envelope.ts";

type Json = Record<string, any>;

/** Protocol-level JSON-RPC error with HTTP status (e.g. -32000 / 409 for idempotency conflict). */
export class UcpProtocolError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly data?: Record<string, unknown>;
  constructor(code: number, message: string, httpStatus = 200, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.data = data;
  }
}

export type UcpCheckoutDeps = AgentCheckoutDeps;

const MAX_LINES = 250;
const MAX_CODES = 250;
const MAX_UNITS = 2_147_483_647;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isObject = (v: unknown): v is Json => Boolean(v && typeof v === "object" && !Array.isArray(v));

const LINK_TYPES: Record<ShopLink["kind"], string> = {
  privacy: "privacy_policy",
  terms_of_service: "terms_of_service",
  refund: "refund_policy",
  shipping: "shipping_policy",
};

const presentLinks = (links: ShopLink[]) => links.map((l) => ({ type: LINK_TYPES[l.kind], url: l.url, title: l.title }));

function handlersOf(deps: UcpCheckoutDeps): UcpPaymentHandlers {
  const p = paymentsFor(deps.orgId);
  return paymentHandlersFor({
    hasStripe: Boolean(deps.checkout.stripe && servesShop(deps.checkout.paymentsShop, deps.orgId)),
    publishableKey: deps.checkout.stripePublishableKey ?? p.publishableKey,
    livemode: livemodeFor(deps.checkout, deps.orgId),
  });
}

function stockMessages(issues: StockIssue[]): Message[] {
  return issues.map((issue) => ({
    type: "error",
    code: issue.code,
    content: issue.content,
    severity: "recoverable",
    path: issue.target === "item" ? `$.line_items[${issue.index}].item.id` : `$.line_items[${issue.index}].quantity`,
  }));
}

function missingMessages(view: OpenAgentCheckout): Message[] {
  return view.missing.map((m) => {
    switch (m.field) {
      case "buyer.email":
        return { type: "error", code: "field_required", content: m.message, severity: "recoverable", path: "$.buyer.email" };
      case "buyer.phone_number":
        return { type: "error", code: "field_required", content: m.message, severity: "recoverable", path: "$.buyer.phone_number" };
      case "shipping_address":
        return { type: "error", code: "field_required", content: m.message, severity: "recoverable", path: "$.fulfillment.methods[0].destinations" };
      case "shipping_undeliverable":
        return { type: "error", code: "address_undeliverable", content: m.message, severity: "recoverable", path: "$.fulfillment.methods[0].destinations[0].address_country" };
      case "shipping_option":
        return { type: "error", code: "field_required", content: m.message, severity: "recoverable", path: "$.fulfillment.methods[0].groups[0].selected_option_id" };
      case "tax_quote":
        return { type: "error", code: "tax_unavailable", content: m.message, severity: "recoverable" };
    }
  });
}

function presentTotals(subtotalMinor: bigint, itemsDiscountMinor: bigint, orderDiscountMinor: bigint, shipping: { title: string; amountMinor: bigint } | null, taxMinor: bigint, totalMinor: bigint) {
  // UCP 2026-08-25 totals.json: exactly one subtotal and one total; discount entries MUST be strictly negative (< 0).
  const out: { type: string; display_text: string; amount: number }[] = [
    { type: "subtotal", display_text: "Subtotal", amount: Number(subtotalMinor) },
  ];
  if (itemsDiscountMinor > 0n) out.push({ type: "items_discount", display_text: "Item discounts", amount: -Number(itemsDiscountMinor) });
  if (orderDiscountMinor > 0n) out.push({ type: "discount", display_text: "Discount", amount: -Number(orderDiscountMinor) });
  if (shipping) out.push({ type: "fulfillment", display_text: shipping.title, amount: Number(shipping.amountMinor) });
  if (taxMinor > 0n) out.push({ type: "tax", display_text: "Tax", amount: Number(taxMinor) });
  out.push({ type: "total", display_text: "Total", amount: Number(totalMinor) });
  return out;
}

const totalChanged = (): Message => ({
  type: "error", code: "total_changed", severity: "requires_buyer_review",
  content: "The total changed since it was last shown. Review the new total, then complete the checkout again.",
});

function presentOpen(
  deps: UcpCheckoutDeps,
  view: OpenAgentCheckout,
  opts: { escalateMessage?: string; extraMessages?: Message[]; paymentInstruments?: Json[] } = {},
): Json {
  const { snapshot, row } = view;
  const line_items = snapshot.entries.map(({ line, variant }, i) => {
    const priced = snapshot.pricing.lines[i];
    const discount = priced.subtotalMinor - priced.totalMinor;
    return {
      id: lineGid(snapshot.cart.token, line.id),
      item: {
        id: gid("ProductVariant", variant.legacyId),
        title: `${variant.product.title}${variant.title && variant.title !== "Default Title" ? ` - ${variant.title}` : ""}`,
        price: Number(priced.unitMinor),
        ...(variant.image ? { image_url: variant.image.url } : {}),
      },
      quantity: line.quantity,
      totals: [
        { type: "subtotal", amount: Number(priced.subtotalMinor) },
        ...(discount > 0n ? [{ type: "items_discount", amount: -Number(discount) }] : []),
        { type: "total", amount: Number(priced.totalMinor) },
      ],
    };
  });

  const messages: Message[] = [
    ...view.warnings.map((w) => ({ type: "warning" as const, code: w.code.toLowerCase(), content: w.message })),
    ...missingMessages(view),
    ...(opts.extraMessages ?? []),
  ];

  let status: "incomplete" | "requires_escalation" | "ready_for_complete";
  if (opts.escalateMessage) {
    status = "requires_escalation";
    messages.push({ type: "error", code: "payment_required", content: opts.escalateMessage, severity: "requires_buyer_review" });
  } else if (view.needsEscalation) {
    status = "requires_escalation";
    messages.push({ type: "error", code: "escalation_required", content: view.escalationReason ?? "Continue at the checkout URL.", severity: view.missing.length ? "requires_buyer_input" : "requires_buyer_review" });
  } else if (view.missing.length) {
    status = "incomplete";
  } else {
    status = "ready_for_complete";
  }

  const buyer: Json = {};
  if (row.buyerFirstName) buyer.first_name = row.buyerFirstName;
  if (row.buyerLastName) buyer.last_name = row.buyerLastName;
  if (snapshot.cart.buyerEmail) buyer.email = snapshot.cart.buyerEmail;
  if (row.buyerPhone ?? snapshot.cart.buyerPhone) buyer.phone_number = row.buyerPhone ?? snapshot.cart.buyerPhone;
  if (Object.keys(row.consent).length) buyer.consent = row.consent;

  const lineIds = line_items.map((l) => l.id);
  const delivery = snapshot.cart.deliveryAddress;
  const destinations = delivery
    ? [{
      type: "shipping_address",
      id: row.fulfillmentDestinationId ?? "dest_1",
      ...(delivery.firstName ? { first_name: delivery.firstName } : {}),
      ...(delivery.lastName ? { last_name: delivery.lastName } : {}),
      ...(delivery.address1 ? { street_address: delivery.address1 } : {}),
      ...(delivery.address2 ? { extended_address: delivery.address2 } : {}),
      ...(delivery.city ? { address_locality: delivery.city } : {}),
      ...(delivery.provinceCode ? { address_region: delivery.provinceCode } : {}),
      ...(delivery.zip ? { postal_code: delivery.zip } : {}),
      address_country: delivery.countryCode,
      ...(delivery.phone ? { phone_number: delivery.phone } : {}),
    }]
    : [];

  const fulfillment = view.shippingRequired
    ? {
      methods: [
        {
          id: "shipping_1",
          type: "shipping",
          line_item_ids: lineIds,
          destinations,
          selected_destination_id: destinations.length ? destinations[0].id : null,
          groups: [
            {
              id: "pkg_1",
              line_item_ids: lineIds,
              selected_option_id: view.selectedShippingOption?.id ?? null,
              options: view.shippingOptions.map((o) => ({
                id: o.id,
                title: o.title,
                totals: [{ type: "total", display_text: o.title, amount: Number(o.amountMinor) }],
              })),
            },
          ],
        },
      ],
    }
    : undefined;

  const appliedDiscounts = snapshot.pricing.applications
    .filter((a) => a.applicable && (a.amountMinor > 0n || a.shippingAmountMinor > 0n))
    .map((a) => ({
      ...(a.code ? { code: a.code } : {}),
      title: a.title,
      amount: Number(a.amountMinor + a.shippingAmountMinor),
      automatic: a.method === "automatic",
    }));

  return {
    ucp: ucpCheckout(handlersOf(deps)),
    id: view.checkoutId,
    status,
    currency: view.currency,
    line_items,
    ...(Object.keys(buyer).length ? { buyer } : {}),
    totals: presentTotals(
      view.subtotalMinor,
      view.itemsDiscountMinor,
      view.orderDiscountMinor,
      view.shippingRequired && view.selectedShippingOption ? { title: view.selectedShippingOption.title, amountMinor: view.shippingMinor } : null,
      view.taxMinor,
      view.totalMinor,
    ),
    ...(fulfillment ? { fulfillment } : {}),
    ...(snapshot.cart.discountCodes.length || appliedDiscounts.length ? { discounts: { codes: snapshot.cart.discountCodes, applied: appliedDiscounts } } : {}),
    payment: { instruments: opts.paymentInstruments ?? [] },
    messages,
    links: presentLinks(view.links),
    continue_url: view.continueUrl,
    expires_at: row.expiresAt.toISOString(),
  };
}

function presentCompleted(deps: UcpCheckoutDeps, view: CompletedAgentCheckout, paymentInstruments: Json[] = []): Json {
  const { order, lines, discounts } = view;
  const line_items = lines.map((l) => {
    const gross = l.unitPriceMinor * BigInt(l.quantity);
    const total = gross - l.discountMinor;
    return {
      id: l.id,
      item: {
        id: l.variantGid ?? l.sku ?? l.id,
        title: `${l.productTitle}${l.variantTitle && l.variantTitle !== "Default Title" ? ` - ${l.variantTitle}` : ""}`,
        price: Number(l.unitPriceMinor),
      },
      quantity: l.quantity,
      totals: [
        { type: "subtotal", amount: Number(gross) },
        ...(l.discountMinor > 0n ? [{ type: "items_discount", amount: -Number(l.discountMinor) }] : []),
        { type: "total", amount: Number(total) },
      ],
    };
  });
  const itemsDiscount = lines.reduce((sum, l) => sum + l.discountMinor, 0n);
  const orderDiscount = order.discountMinor > itemsDiscount ? order.discountMinor - itemsDiscount : 0n;
  const shipMethod = order.shippingMethod as { title?: string } | null;
  const shipping = order.shippingMinor > 0n || shipMethod
    ? { title: shipMethod?.title ?? "Shipping", amountMinor: order.shippingMinor }
    : null;
  return {
    ucp: ucpCheckout(handlersOf(deps)),
    id: view.checkoutId,
    status: "completed",
    currency: order.currency,
    buyer: {
      email: order.email,
      ...(view.row.buyerFirstName ? { first_name: view.row.buyerFirstName } : {}),
      ...(view.row.buyerLastName ? { last_name: view.row.buyerLastName } : {}),
      ...(order.phone ? { phone_number: order.phone } : {}),
    },
    line_items,
    totals: presentTotals(order.subtotalMinor, itemsDiscount, orderDiscount, shipping, order.taxMinor, order.totalMinor),
    ...(discounts.length ? { discounts: { codes: discounts.map((d) => d.code), applied: discounts.map((d) => ({ code: d.code, title: d.code, amount: Number(d.amountMinor), automatic: false })) } } : {}),
    payment: { instruments: paymentInstruments },
    messages: [],
    links: presentLinks(view.links),
    order: {
      id: view.orderCapabilityId,
      label: `#${order.number}`,
      permalink_url: view.orderPermalinkUrl,
    },
  };
}

function presentCanceled(deps: UcpCheckoutDeps, view: Extract<AgentCheckoutView, { state: "canceled" }>): Json {
  const snap = view.snapshot ?? {};
  return {
    ucp: ucpCheckout(handlersOf(deps)),
    id: view.checkoutId,
    status: "canceled",
    currency: typeof snap.currency === "string" ? snap.currency : "CAD",
    line_items: Array.isArray(snap.line_items) ? snap.line_items : [],
    totals: Array.isArray(snap.totals) ? snap.totals : [
      { type: "subtotal", display_text: "Subtotal", amount: 0 },
      { type: "total", display_text: "Total", amount: 0 },
    ],
    messages: [{ type: "info", code: "checkout_canceled", content: "Checkout canceled." }],
    links: presentLinks(view.links),
  };
}

function presentView(deps: UcpCheckoutDeps, view: AgentCheckoutView): Json {
  if (view.state === "completed") return presentCompleted(deps, view);
  if (view.state === "canceled") return presentCanceled(deps, view);
  return presentOpen(deps, view);
}

/** Parses UCP checkout create/update input, enforcing strict schema validation before any DB write. */
function parseCheckoutBody(args: Json, mode: "create" | "update"): {
  cartId?: string;
  lines?: AgentLineInput[];
  buyer?: AgentBuyerInput;
  address?: AgentAddressInput | null;
  countryCode?: string;
  discountCodes?: string[];
  selectedShippingOptionId?: string | null;
  fulfillmentDestinationId?: string | null;
  consent?: Record<string, unknown>;
} {
  const body = args.checkout;
  if (!isObject(body)) throw new InvalidParams("checkout is required and must be an object");
  if ("id" in body) throw new InvalidParams("checkout must not contain id: pass id as a top-level argument");

  const cartId = typeof body.cart_id === "string" && body.cart_id.trim() ? body.cart_id.trim() : undefined;
  let lines: AgentLineInput[] | undefined;
  if (body.line_items !== undefined) {
    if (!Array.isArray(body.line_items)) throw new InvalidParams("checkout.line_items must be an array");
    if (body.line_items.length > MAX_LINES) throw new InvalidParams(`checkout.line_items takes at most ${MAX_LINES} lines`);
    if (body.line_items.length > 0 || !cartId) {
      let units = 0;
      lines = body.line_items.map((l: unknown, i: number) => {
        if (!isObject(l) || !isObject(l.item) || typeof l.item.id !== "string" || !l.item.id.trim()) {
          throw new InvalidParams(`checkout.line_items[${i}].item.id must be a non-empty string`);
        }
        if (!Number.isInteger(l.quantity) || l.quantity < 1) {
          throw new InvalidParams(`checkout.line_items[${i}].quantity must be a whole number of at least 1`);
        }
        if (l.id !== undefined && typeof l.id !== "string") {
          throw new InvalidParams(`checkout.line_items[${i}].id must be a string`);
        }
        units += l.quantity;
        return { id: l.id, itemId: l.item.id.trim(), quantity: l.quantity };
      });
      if (units > MAX_UNITS) throw new InvalidParams("checkout.line_items hold more units than a checkout can");
    }
  }
  if (mode === "create" && !cartId && (!lines || !lines.length)) {
    throw new InvalidParams("checkout.line_items (non-empty) or checkout.cart_id is required");
  }
  if (mode === "update" && lines === undefined) {
    throw new InvalidParams("checkout.line_items is required on update_checkout");
  }

  let buyer: AgentBuyerInput | undefined;
  let consent: Record<string, unknown> | undefined;
  if (body.buyer !== undefined) {
    if (!isObject(body.buyer)) throw new InvalidParams("checkout.buyer must be an object");
    if (body.buyer.email !== undefined && (typeof body.buyer.email !== "string" || body.buyer.email.length > 254 || !EMAIL.test(body.buyer.email))) {
      throw new InvalidParams("checkout.buyer.email must be a valid email address");
    }
    if (body.buyer.first_name !== undefined && typeof body.buyer.first_name !== "string") throw new InvalidParams("checkout.buyer.first_name must be a string");
    if (body.buyer.last_name !== undefined && typeof body.buyer.last_name !== "string") throw new InvalidParams("checkout.buyer.last_name must be a string");
    if (body.buyer.phone_number !== undefined && typeof body.buyer.phone_number !== "string") throw new InvalidParams("checkout.buyer.phone_number must be a string");
    buyer = {
      ...(body.buyer.email !== undefined ? { email: body.buyer.email } : {}),
      ...(body.buyer.first_name !== undefined ? { firstName: body.buyer.first_name } : {}),
      ...(body.buyer.last_name !== undefined ? { lastName: body.buyer.last_name } : {}),
      ...(body.buyer.phone_number !== undefined ? { phone: body.buyer.phone_number } : {}),
    };
    if (body.buyer.consent !== undefined) {
      if (!isObject(body.buyer.consent)) throw new InvalidParams("checkout.buyer.consent must be an object");
      const tooLarge = freeFormTooLarge("checkout.buyer.consent", body.buyer.consent);
      if (tooLarge) throw new InvalidParams(tooLarge);
      consent = body.buyer.consent;
    }
  }

  let countryCode: string | undefined;
  if (body.context !== undefined) {
    if (!isObject(body.context)) throw new InvalidParams("checkout.context must be an object");
    if (body.context.address_country !== undefined) {
      if (typeof body.context.address_country !== "string" || !/^[A-Za-z]{2}$/.test(body.context.address_country)) {
        throw new InvalidParams("checkout.context.address_country must be a two-letter country code");
      }
      countryCode = body.context.address_country.toUpperCase();
    }
  }

  let discountCodes: string[] | undefined;
  if (body.discounts !== undefined) {
    if (!isObject(body.discounts)) throw new InvalidParams("checkout.discounts must be an object");
    if (body.discounts.codes !== undefined) {
      if (!Array.isArray(body.discounts.codes) || body.discounts.codes.length > MAX_CODES || body.discounts.codes.some((c: unknown) => typeof c !== "string" || !c || c.length > 255)) {
        throw new InvalidParams(`checkout.discounts.codes must be a list of at most ${MAX_CODES} non-empty strings`);
      }
      discountCodes = body.discounts.codes;
    }
  }

  let address: AgentAddressInput | null | undefined;
  let selectedShippingOptionId: string | null | undefined;
  let fulfillmentDestinationId: string | null | undefined;
  if (body.fulfillment !== undefined) {
    if (!isObject(body.fulfillment)) throw new InvalidParams("checkout.fulfillment must be an object");
    if (body.fulfillment.methods !== undefined) {
      if (!Array.isArray(body.fulfillment.methods)) throw new InvalidParams("checkout.fulfillment.methods must be an array");
      const shippingMethod = body.fulfillment.methods.find((m: unknown) => isObject(m) && (m.type === undefined || m.type === "shipping"));
      if (isObject(shippingMethod)) {
        if (Array.isArray(shippingMethod.destinations)) {
          if (!shippingMethod.destinations.length) {
            address = null;
          } else {
            const selectedId = typeof shippingMethod.selected_destination_id === "string" ? shippingMethod.selected_destination_id : undefined;
            const dest = (selectedId ? shippingMethod.destinations.find((d: unknown) => isObject(d) && d.id === selectedId) : undefined)
              ?? shippingMethod.destinations[0];
            if (isObject(dest)) {
              const country = typeof dest.address_country === "string" && dest.address_country.trim() ? dest.address_country.trim() : countryCode;
              if (!country) throw new InvalidParams("fulfillment destination requires address_country");
              fulfillmentDestinationId = typeof dest.id === "string" && dest.id ? dest.id : "dest_1";
              address = {
                country,
                line1: typeof dest.street_address === "string" ? dest.street_address : null,
                line2: typeof dest.extended_address === "string" ? dest.extended_address : null,
                city: typeof dest.address_locality === "string" ? dest.address_locality : null,
                province: typeof dest.address_region === "string" ? dest.address_region : null,
                postalCode: typeof dest.postal_code === "string" ? dest.postal_code : null,
                firstName: typeof dest.first_name === "string" ? dest.first_name : null,
                lastName: typeof dest.last_name === "string" ? dest.last_name : null,
                name: typeof dest.full_name === "string" ? dest.full_name : null,
                phone: typeof dest.phone_number === "string" ? dest.phone_number : null,
              };
            }
          }
        }
        if (Array.isArray(shippingMethod.groups) && isObject(shippingMethod.groups[0]) && "selected_option_id" in shippingMethod.groups[0]) {
          const opt = shippingMethod.groups[0].selected_option_id;
          selectedShippingOptionId = typeof opt === "string" ? opt : null;
        }
      }
    }
  }

  return { cartId, lines, buyer, address, countryCode, discountCodes, selectedShippingOptionId, fulfillmentDestinationId, consent };
}

function parseBillingAddress(raw: unknown): DirectAddress | null {
  if (!isObject(raw)) return null;
  return {
    name: [raw.first_name, raw.last_name].filter((x) => typeof x === "string" && x).join(" ") || (typeof raw.full_name === "string" ? raw.full_name : null),
    line1: typeof raw.street_address === "string" ? raw.street_address : null,
    line2: typeof raw.extended_address === "string" ? raw.extended_address : null,
    city: typeof raw.address_locality === "string" ? raw.address_locality : null,
    state: typeof raw.address_region === "string" ? raw.address_region : null,
    postalCode: typeof raw.postal_code === "string" ? raw.postal_code : null,
    country: typeof raw.address_country === "string" ? raw.address_country.toUpperCase() : null,
  };
}

function extractPaymentCharge(instrument: Json, livemode: boolean): DirectPaymentCharge | { error: string } {
  const handlerId = instrument.handler_id;
  if (typeof handlerId !== "string" || handlerId !== STRIPE_HANDLER_ID) {
    return { error: `Unsupported payment handler_id ${JSON.stringify(echoableId(handlerId) ?? "[redacted]")}. Expected ${STRIPE_HANDLER_ID}.` };
  }
  const cred = instrument.credential;
  if (!isObject(cred) || typeof cred.token !== "string" || !cred.token.trim()) {
    return { error: "payment.instruments[0].credential.token is required." };
  }
  const token = cred.token.trim();
  const type = typeof cred.type === "string" ? cred.type : "token";
  if (type === "stripe_payment_token" || type === "spt" || token.startsWith("spt_")) {
    return { kind: "shared_payment_token", token };
  }
  // pm_* and tok_* are Stripe's test fixtures: a live shop takes a shared payment token only.
  if (token.startsWith("tok_") || token.startsWith("pm_")) {
    if (livemode) return { error: "Test payment credentials (pm_*, tok_*) are accepted only in Stripe test mode; use a shared payment token (spt_*)." };
    return token.startsWith("tok_") ? { kind: "card_token", cardToken: token } : { kind: "payment_method", paymentMethod: token };
  }
  return { error: "Unrecognized Stripe payment credential token format (expected spt_*, pm_*, or tok_*)." };
}

/**
 * An instrument's id or handler id as it may be echoed, or undefined. An id is the platform's own token (a UUID or a dated id has hyphenated digit
 * runs): nine digits in a row, or a run of 13 to 19 digits split by single spaces or hyphens that passes the Luhn check, anywhere in it, drops it. A
 * whole UUID is never a card number, so its runs are not checked (a random one could hold a Luhn-valid run).
 */
function echoableId(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > 128 || /\d{9,}/.test(v)) return undefined;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return v;
  for (const run of v.match(/\d(?:[ -]?\d)*/g) ?? []) {
    const digits = run.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return undefined;
  }
  return v;
}

/**
 * What of a payment instrument may be echoed back in a response, and so be kept in the replay cache: an allowlist of display fields. The
 * credential, and any other field a platform chose to send (a number, a code, a token under another name), is dropped.
 */
function sanitizeInstrument(instrument: Json): Json {
  // Nine digits or more, spaced or hyphenated as a card number is typed, is not display text (the check safeMetadata makes in src/acp/delegated-payment.ts).
  const text = (v: unknown, max: number) => (typeof v === "string" && v.length <= max && !/\d(?:[ -]?\d){8,}/.test(v) ? v : undefined);
  const display: Json = {};
  if (isObject(instrument.display)) {
    const brand = text(instrument.display.brand, 32);
    const lastDigits = typeof instrument.display.last_digits === "string" && /^\d{2,4}$/.test(instrument.display.last_digits) ? instrument.display.last_digits : undefined;
    if (brand) display.brand = brand;
    if (lastDigits) display.last_digits = lastDigits;
  }
  const id = echoableId(instrument.id);
  const handlerId = echoableId(instrument.handler_id);
  const type = text(instrument.type, 32);
  return {
    ...(id ? { id } : {}),
    ...(handlerId ? { handler_id: handlerId } : {}),
    ...(type ? { type } : {}),
    ...(typeof instrument.selected === "boolean" ? { selected: instrument.selected } : {}),
    ...(Object.keys(display).length ? { display } : {}),
  };
}

const idArg = (args: Json): string => {
  if (typeof args.id !== "string" || !args.id.trim()) throw new InvalidParams("id is required");
  return args.id.trim();
};

const profileUrlOf = (args: Json): string | null => (typeof args.meta?.["ucp-agent"]?.profile === "string" ? args.meta["ucp-agent"].profile : null);

/** Settings > Agentic commerce > Agent checkout: Off blocks ACP and UCP checkout calls while leaving discovery public. */
async function requireAgentCheckoutEnabled(deps: Pick<UcpCheckoutDeps, "db" | "orgId">): Promise<void> {
  if (!(await agentAllowance(deps.db, deps.orgId)).acpEnabled) {
    throw new UcpProtocolError(-32001, "Agent checkout is disabled for this shop.", 403, { code: "agent_checkout_disabled" });
  }
}

/**
 * A checkout a platform made with a verified signature records its cart as that platform's (cm__ucp_cart_origins, as create_cart does), so the order it
 * becomes is that platform's to read with get_order, by either id. A cart some platform already made keeps its first origin.
 */
export async function createCheckout(deps: UcpCheckoutDeps & { caller?: Caller }, args: Json): Promise<Json> {
  await requireAgentCheckoutEnabled(deps);
  const parsed = parseCheckoutBody(args, "create");
  const made = await createAgentCheckout(deps, {
    protocol: "ucp",
    agentProfileUrl: profileUrlOf(args),
    ...parsed,
  });
  if (made.kind === "cart_not_found") return notFound(CAP.checkout, "Cart not found or has expired");
  if (made.kind === "invalid_items") throw new InvalidParams(made.message);
  if (made.kind === "stock_issues") return errorResult(CAP.checkout, stockMessages(made.issues));
  if (made.kind === "user_errors") {
    return errorResult(CAP.checkout, made.errors.map((e) => ({ type: "error", code: e.code === "INVALID" ? "invalid_input" : e.code.toLowerCase(), content: e.message, severity: "recoverable" })));
  }
  if (deps.caller?.platform) {
    await deps.db.insert(ucpCartOrigins).values({ orgId: deps.orgId, cartId: made.view.row.cartId, platformId: deps.caller.platform.id }).onConflictDoNothing();
  }
  return presentOpen(deps, made.view);
}

export async function getCheckout(deps: UcpCheckoutDeps, args: Json): Promise<Json> {
  const id = idArg(args);
  const view = await loadAgentCheckout(deps, id, "ucp", { record: true });
  if (!view) return notFound(CAP.checkout, "Checkout not found or has expired");
  return presentView(deps, view);
}

/**
 * `update_checkout` replaces the checkout (docs/ucp.md, the UCP spec): what the body leaves out is cleared, not kept. The parsed body becomes the whole target
 * state: no buyer fields, recipient, shipping choice, discount codes or consent unless the body names them. (Lines are already required on update.)
 */
function replacementOf(parsed: ReturnType<typeof parseCheckoutBody>): ReturnType<typeof parseCheckoutBody> {
  return {
    ...parsed,
    buyer: { email: null, firstName: null, lastName: null, phone: null, ...parsed.buyer },
    address: parsed.address === undefined ? null : parsed.address,
    fulfillmentDestinationId: parsed.fulfillmentDestinationId === undefined ? null : parsed.fulfillmentDestinationId,
    selectedShippingOptionId: parsed.selectedShippingOptionId === undefined ? null : parsed.selectedShippingOptionId,
    discountCodes: parsed.discountCodes ?? [],
    consent: parsed.consent ?? {},
  };
}

export async function updateCheckout(deps: UcpCheckoutDeps, args: Json): Promise<Json> {
  await requireAgentCheckoutEnabled(deps);
  const id = idArg(args);
  const parsed = replacementOf(parseCheckoutBody(args, "update"));
  const current = await loadAgentCheckout(deps, id, "ucp");
  if (!current) return notFound(CAP.checkout, "Checkout not found or has expired");
  if (current.state === "completed") {
    return errorResult(CAP.checkout, [{ type: "error", code: "checkout_completed", content: "A completed checkout cannot be updated.", severity: "unrecoverable" }]);
  }
  if (current.state === "canceled") {
    return errorResult(CAP.checkout, [{ type: "error", code: "checkout_canceled", content: "A canceled checkout cannot be updated.", severity: "unrecoverable" }]);
  }
  const updated = await updateAgentCheckout(deps, current, parsed);
  if (updated.kind === "stock_issues") return errorResult(CAP.checkout, stockMessages(updated.issues));
  if (updated.kind === "user_errors") {
    return errorResult(CAP.checkout, updated.errors.map((e) => ({ type: "error", code: e.code === "INVALID" ? "invalid_input" : e.code.toLowerCase(), content: e.message, severity: "recoverable" })));
  }
  if (updated.kind !== "ok") return errorResult(CAP.checkout, [{ type: "error", code: "invalid_input", content: "Checkout update failed.", severity: "recoverable" }]);
  return presentOpen(deps, updated.view);
}

export async function completeCheckout(deps: UcpCheckoutDeps, args: Json): Promise<Json> {
  const id = idArg(args);
  const idempotencyKey = args.meta?.["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new InvalidParams("complete_checkout requires meta['idempotency-key']");
  }
  const body = args.checkout;
  if (!isObject(body)) throw new InvalidParams("checkout is required and must be an object");
  if ("id" in body) throw new InvalidParams("checkout must not contain id: pass id as a top-level argument");
  if (body.payment !== undefined && !isObject(body.payment)) throw new InvalidParams("checkout.payment must be an object");
  // The capability is proved before any stored answer is read: the replay cache is scoped by the checkout's id alone.
  if (!(await ownsAgentCheckout(deps, id, "ucp"))) return notFound(CAP.checkout, "Checkout not found or has expired");

  const idem = await withAgentIdempotency<Json>(deps.db, deps.orgId, `ucp:complete_checkout:${agentSessionRef(id)}`, idempotencyKey, body, async () => {
    const current = await loadAgentCheckout(deps, id, "ucp");
    if (!current) return { httpStatus: 200, body: notFound(CAP.checkout, "Checkout not found or has expired") };
    if (current.state === "completed") return { httpStatus: 200, body: presentCompleted(deps, current) };
    if (current.state === "canceled") {
      return { httpStatus: 200, body: errorResult(CAP.checkout, [{ type: "error", code: "checkout_canceled", content: "A canceled checkout cannot be completed.", severity: "unrecoverable" }]) };
    }
    // Check the kill switch after idempotency replay and already-completed short-circuits so an agent retrying a lost response still gets its order receipt.
    await requireAgentCheckoutEnabled(deps);

    // The agent completes only the total it was shown. If the price moved since (a tax quote, a browser edit), show it again first.
    if (!quoteMatches(current)) return { httpStatus: 200, transient: true, body: presentOpen(deps, await recordQuote(deps, current), { extraMessages: [totalChanged()] }) };

    // Apply optional buyer consent sent on complete_checkout (dev.ucp.shopping.buyer_consent).
    let active: OpenAgentCheckout = current;
    if (isObject(body.buyer?.consent)) {
      const tooLarge = freeFormTooLarge("checkout.buyer.consent", body.buyer.consent);
      if (tooLarge) throw new InvalidParams(tooLarge);
      const updated = await updateAgentCheckout(deps, current, { consent: body.buyer.consent }, { record: "if_unchanged" });
      if (updated.kind === "ok") active = updated.view;
    }

    if (active.missing.length) {
      return { httpStatus: 200, body: presentOpen(deps, active) };
    }

    // Settings > Agentic commerce > Agent allowances: an order over the cap is the buyer's to finish, never an agent's.
    if (overAllowance(active.totalMinor, active.currency, await agentAllowance(deps.db, deps.orgId))) {
      throw new UcpProtocolError(-32001, OVER_ALLOWANCE_MESSAGE, 403, { code: "agent_allowance_exceeded" });
    }

    const instruments = Array.isArray(body.payment?.instruments) ? body.payment.instruments : [];
    if (instruments.length > 1) {
      return {
        httpStatus: 200,
        body: presentOpen(deps, active, {
          extraMessages: [{ type: "error", code: "payment_failed", content: "Only one payment instrument is supported per checkout.", severity: "recoverable", path: "$.payment.instruments" }],
        }),
      };
    }

    // No payment instrument (or server cannot pay programmatically): hand off to Archway's hosted checkout page via continue_url.
    if ((instruments.length === 0 && active.totalMinor > 0n) || active.needsEscalation) {
      return {
        httpStatus: 200,
        body: presentOpen(deps, active, { escalateMessage: active.escalationReason ?? "Complete payment at the checkout URL." }),
      };
    }

    let charge: DirectPaymentCharge | null = null;
    let billingAddress: DirectAddress | null = null;
    const safeInstruments: Json[] = [];
    if (instruments.length === 1) {
      const instr = instruments[0];
      if (!isObject(instr)) throw new InvalidParams("checkout.payment.instruments[0] must be an object");
      safeInstruments.push(sanitizeInstrument(instr));
      billingAddress = parseBillingAddress(instr.billing_address);
      if (active.totalMinor > 0n) {
        const extracted = extractPaymentCharge(instr, livemodeFor(deps.checkout, deps.orgId));
        if ("error" in extracted) {
          return {
            httpStatus: 200,
            body: presentOpen(deps, active, {
              extraMessages: [{ type: "error", code: "payment_failed", content: extracted.error, severity: "recoverable", path: "$.payment.instruments[0]" }],
              paymentInstruments: safeInstruments,
            }),
          };
        }
        charge = extracted;
      }
    }

    const completed = await completeAgentCheckout(deps, active, { idempotencyKey, payment: charge, billingAddress });
    if (completed.kind === "completed") {
      return { httpStatus: 200, body: presentCompleted(deps, completed.view, safeInstruments) };
    }
    const { outcome } = completed;
    if (outcome.kind === "not_configured") {
      return { httpStatus: 200, body: presentOpen(deps, active, { escalateMessage: "Complete payment at the checkout URL." }) };
    }
    if (outcome.kind === "total_changed") {
      const fresh = await loadAgentCheckout(deps, id, "ucp", { record: true });
      return { httpStatus: 200, transient: true, body: fresh?.state === "open" ? presentOpen(deps, fresh, { extraMessages: [totalChanged()], paymentInstruments: safeInstruments }) : presentOpen(deps, active, { extraMessages: [totalChanged()] }) };
    }
    if (outcome.kind === "payment_pending") {
      return {
        httpStatus: 200,
        transient: true,
        body: presentOpen(deps, active, {
          extraMessages: [{ type: "error", code: "payment_pending", content: outcome.message, severity: "recoverable", path: "$.payment" }],
          paymentInstruments: safeInstruments,
        }),
      };
    }
    if (outcome.kind === "payment_failed") {
      if (outcome.requiresAction) {
        return {
          httpStatus: 200,
          body: presentOpen(deps, active, { escalateMessage: outcome.message, paymentInstruments: safeInstruments }),
        };
      }
      return {
        httpStatus: 200,
        body: presentOpen(deps, active, {
          extraMessages: [{ type: "error", code: "payment_failed", content: outcome.message, severity: "recoverable", path: "$.payment" }],
          paymentInstruments: safeInstruments,
        }),
      };
    }
    if (outcome.kind === "refused") {
      const code = outcome.reason === "out_of_stock" ? "out_of_stock" : outcome.reason === "unavailable" ? "item_unavailable" : outcome.reason;
      return {
        httpStatus: 200,
        body: presentOpen(deps, active, {
          extraMessages: [{ type: "error", code, content: outcome.message, severity: "recoverable" }],
          paymentInstruments: safeInstruments,
        }),
      };
    }
    return { httpStatus: 200, body: presentOpen(deps, active, { escalateMessage: "This checkout is already paid. Open the confirmation page." }) };
  }, { redactKey: parseAgentCheckoutId(id)?.key, linkDeps: deps });

  if (idem.kind === "conflict") throw new UcpProtocolError(-32000, "idempotency key was already used with a different request payload", 409, { code: "idempotency_conflict" });
  if (idem.kind === "in_flight") throw new UcpProtocolError(-32000, "a request with this idempotency key is already in flight", 409, { code: "idempotency_in_flight" });
  return idem.body;
}

export async function cancelCheckout(deps: UcpCheckoutDeps, args: Json): Promise<Json> {
  const id = idArg(args);
  const idempotencyKey = args.meta?.["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new InvalidParams("cancel_checkout requires meta['idempotency-key']");
  }
  if (!(await ownsAgentCheckout(deps, id, "ucp"))) return notFound(CAP.checkout, "Checkout not found or has expired");
  const idem = await withAgentIdempotency<Json>(deps.db, deps.orgId, `ucp:cancel_checkout:${agentSessionRef(id)}`, idempotencyKey, { id }, async () => {
    const current = await loadAgentCheckout(deps, id, "ucp");
    if (!current) return { httpStatus: 200, body: notFound(CAP.checkout, "Checkout not found or has expired") };
    if (current.state === "completed") {
      return { httpStatus: 200, body: errorResult(CAP.checkout, [{ type: "error", code: "checkout_not_cancelable", content: "A completed checkout cannot be canceled.", severity: "unrecoverable" }]) };
    }
    if (current.state === "canceled") return { httpStatus: 200, body: presentCanceled(deps, current) };
    const pre = presentOpen(deps, current);
    const canceled = await cancelAgentCheckout(deps, current, { currency: pre.currency, line_items: pre.line_items, totals: pre.totals });
    if (canceled.kind === "payment_in_progress") {
      return { httpStatus: 200, transient: true, body: errorResult(CAP.checkout, [{ type: "error", code: "payment_in_progress", content: "A payment on this checkout is in progress, so it cannot be canceled. Read the checkout again to see how it ended.", severity: "recoverable" }]) };
    }
    if (canceled.kind === "provider_unavailable") {
      return { httpStatus: 200, transient: true, body: errorResult(CAP.checkout, [{ type: "error", code: "provider_unavailable", content: "The payment provider could not confirm the checkout is closed. Try again in a moment.", severity: "recoverable" }]) };
    }
    return { httpStatus: 200, body: presentCanceled(deps, canceled.view) };
  }, { redactKey: parseAgentCheckoutId(id)?.key, linkDeps: deps });

  if (idem.kind === "conflict") throw new UcpProtocolError(-32000, "idempotency key was already used with a different request payload", 409, { code: "idempotency_conflict" });
  if (idem.kind === "in_flight") throw new UcpProtocolError(-32000, "a request with this idempotency key is already in flight", 409, { code: "idempotency_in_flight" });
  return idem.body;
}

/**
 * An agent checkout's order (ord_…) in FD2's shape. Who may read it is decided before (readableOrder in src/ucp/order.ts). Only a reader who came with the
 * order's status link is shown it again; a platform or a token holder gets the storefront, as SMCP's order does.
 */
export async function getOrder(deps: UcpCheckoutDeps, args: Json, opts: { statusLink?: boolean } = {}): Promise<Json> {
  const id = idArg(args);
  const found = await loadAgentOrder(deps, id);
  if (!found) return notFound(CAP.order, "Order not found");
  const { order, lines, fulfillments: fuls, refunds: refs } = found;
  const fulfilledByLine = new Map<string, number>();
  for (const f of fuls) {
    if (f.row.status === "cancelled" || f.row.status === "failure") continue;
    for (const fl of f.lines) fulfilledByLine.set(fl.orderLineId, (fulfilledByLine.get(fl.orderLineId) ?? 0) + fl.quantity);
  }
  const line_items = lines.map((l) => {
    const totalQty = order.status === "cancelled" ? 0 : (l.editedQuantity ?? l.quantity);
    const fulfilledQty = Math.min(totalQty, fulfilledByLine.get(l.id) ?? 0);
    const status = totalQty === 0 ? "removed" : fulfilledQty >= totalQty ? "fulfilled" : fulfilledQty > 0 ? "partial" : "processing";
    const gross = l.unitPriceMinor * BigInt(l.quantity);
    const total = gross - l.discountMinor;
    return {
      id: l.id,
      item: {
        id: l.variantGid ?? l.sku ?? l.id,
        title: `${l.productTitle}${l.variantTitle && l.variantTitle !== "Default Title" ? ` - ${l.variantTitle}` : ""}`,
        price: Number(l.unitPriceMinor),
      },
      quantity: { original: l.quantity, total: totalQty, fulfilled: fulfilledQty },
      totals: [
        { type: "subtotal", amount: Number(gross) },
        ...(l.discountMinor > 0n ? [{ type: "items_discount", amount: -Number(l.discountMinor) }] : []),
        { type: "total", amount: Number(total) },
      ],
      status,
    };
  });
  const itemsDiscount = lines.reduce((sum, l) => sum + l.discountMinor, 0n);
  const orderDiscount = order.discountMinor > itemsDiscount ? order.discountMinor - itemsDiscount : 0n;
  const shipMethod = order.shippingMethod as { title?: string } | null;
  const shipping = order.shippingMinor > 0n || shipMethod ? { title: shipMethod?.title ?? "Shipping", amountMinor: order.shippingMinor } : null;

  const adjustments: Json[] = refs.map((r) => ({
    id: r.id,
    type: "refund",
    occurred_at: r.createdAt.toISOString(),
    status: r.status === "succeeded" ? "completed" : r.status === "failed" ? "failed" : "pending",
    totals: [{ type: "total", display_text: "Refund", amount: -Number(r.amountMinor) }],
    ...(r.reason ? { description: r.reason } : {}),
  }));
  if (order.status === "cancelled") {
    adjustments.push({
      id: `cancel_${order.id}`,
      type: "cancellation",
      occurred_at: (order.cancelledAt ?? order.updatedAt).toISOString(),
      status: "completed",
      ...(order.cancelReason ? { description: order.cancelReason } : {}),
    });
  }

  return {
    ucp: ucp(CAP.order, { status: "success" }),
    id: found.orderCapabilityId,
    label: `#${order.number}`,
    checkout_id: found.checkoutId,
    permalink_url: opts.statusLink ? found.orderPermalinkUrl : `${deps.storefrontUrl.replace(/\/+$/, "")}/`,
    line_items,
    fulfillment: {
      expectations: [],
      events: fuls.map((f) => ({
        id: f.row.id,
        occurred_at: f.row.createdAt.toISOString(),
        type: f.row.shipmentStatus ?? f.row.status,
        line_items: f.lines.map((fl) => ({ id: fl.orderLineId, quantity: fl.quantity })),
        ...(f.row.trackingNumber ? { tracking_number: f.row.trackingNumber } : {}),
        ...(f.row.trackingUrl ? { tracking_url: f.row.trackingUrl } : {}),
        ...(f.row.trackingCompany ? { carrier: f.row.trackingCompany } : {}),
      })),
    },
    ...(adjustments.length ? { adjustments } : {}),
    currency: order.currency,
    totals: presentTotals(order.subtotalMinor, itemsDiscount, orderDiscount, shipping, order.taxMinor, order.totalMinor),
  };
}
