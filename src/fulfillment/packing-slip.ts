// The packing slip: one printable page per fulfilment order (the part of an order that is packed at one location), drawn from a per-shop Liquid
// template with the shop's branding and the location's address. No row in cm__packing_slip_templates: the built-in template below.
//
// The engine is liquidjs, pinned in package.json. It is set up for templates that a merchant writes and the server renders:
//   - no file access (`templates: {}`: include and render find only what is given, which is nothing), so a template cannot read the disk;
//   - every output is HTML-escaped (`outputEscape: "escape"`), so an order note or an address cannot add markup;
//   - `ownPropertyOnly`, a parse size limit, a render time limit and a memory limit bound what a template can cost.
// The template is markup a person wrote and a slip carries a customer's name, address and phone, so a slip may not be able to reach another host:
//   - the rendered markup goes through sanitizeSlipHtml (slip-html.ts): an allow-list of tags and attributes, images only from the shop's own files or inline, no
//     link, meta, style import, script or form;
//   - the page that carries slips sends a Content-Security-Policy (pageCsp) that loads nothing but the shop's own images and inline styles, and no referrer.
import { eq, and, sql } from "drizzle-orm";
import { Liquid } from "liquidjs";
import { UserError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { locations, packingSlipTemplates, shops } from "../db/schema.ts";
import { findOrder, queueEvent } from "../orders/common.ts";
import { escapeHtml } from "../http/html.ts";
import { deliveryInstructions } from "./local-delivery.ts";
import { fulfillmentOrdersOf } from "./orders.ts";
import { sanitizeSlipHtml, shopImageUrl } from "./slip-html.ts";
import type { SlipImagePolicy } from "./slip-html.ts";

export const MAX_TEMPLATE_CHARS = 100_000;
export const MAX_SLIPS = 100;

export const engine = new Liquid({
  templates: {}, outputEscape: "escape", ownPropertyOnly: true, strictFilters: true, strictVariables: false,
  parseLimit: MAX_TEMPLATE_CHARS, renderLimit: 1000, memoryLimit: 32e6, dateFormat: "%Y-%m-%d", timezoneOffset: 0,
});

/**
 * What a template can use. `shop` (name, email, logo_url), `order` (name, number, created_at, email, phone, note, shipping_address, shipping_method,
 * delivery_method, delivery_instructions), `location` (name and its address), `fulfillment_order` (id, status, delivery_method, on_hold), `line_items`
 * (title, variant_title, sku, quantity), `printed_at`.
 */
export const DEFAULT_TEMPLATE = `<section class="slip">
  <header class="slip-head">
    {% if shop.logo_url != blank %}<img class="logo" src="{{ shop.logo_url }}" alt="{{ shop.name }}">{% else %}<h1>{{ shop.name }}</h1>{% endif %}
    <div class="slip-title"><h2>Packing slip</h2><p>Order {{ order.name }}<br>{{ order.created_at | date: "%Y-%m-%d" }}</p></div>
  </header>
  {% if fulfillment_order.on_hold %}<p class="banner">On hold. Do not ship yet.</p>{% endif %}
  <div class="cols">
    <div>
      <h3>{% if order.delivery_method == "PICK_UP" %}Pick up by{% else %}Ship to{% endif %}</h3>
      <p>{{ order.shipping_address.name }}<br>
      {% if order.shipping_address.address1 != blank %}{{ order.shipping_address.address1 }}<br>{% endif %}
      {% if order.shipping_address.address2 != blank %}{{ order.shipping_address.address2 }}<br>{% endif %}
      {{ order.shipping_address.city }} {{ order.shipping_address.province_code }} {{ order.shipping_address.zip }}<br>
      {{ order.shipping_address.country_code }}</p>
      {% if order.phone != blank %}<p>{{ order.phone }}</p>{% endif %}
    </div>
    <div>
      <h3>Packed at</h3>
      <p>{{ location.name }}<br>
      {% if location.address.address1 != blank %}{{ location.address.address1 }}<br>{% endif %}
      {{ location.address.city }} {{ location.address.province_code }} {{ location.address.zip }}<br>
      {{ location.address.country_code }}</p>
    </div>
    <div>
      <h3>Delivery</h3>
      <p>{% if order.shipping_method.title != blank %}{{ order.shipping_method.title }}{% else %}Not set{% endif %}</p>
    </div>
  </div>
  {% if order.delivery_instructions != blank %}<p class="note"><strong>Delivery instructions.</strong> {{ order.delivery_instructions }}</p>{% endif %}
  {% if order.note != blank %}<p class="note"><strong>Order note.</strong> {{ order.note }}</p>{% endif %}
  <table>
    <thead><tr><th>Item</th><th>SKU</th><th class="qty">Quantity</th></tr></thead>
    <tbody>
    {% for line in line_items %}<tr><td>{{ line.title }}{% if line.variant_title %} <span class="muted">{{ line.variant_title }}</span>{% endif %}</td><td>{{ line.sku }}</td><td class="qty">{{ line.quantity }}</td></tr>
    {% endfor %}
    </tbody>
  </table>
  <footer>{{ shop.name }}{% if shop.email != blank %} - {{ shop.email }}{% endif %}</footer>
</section>`;

const PAGE_STYLE = `
@page { margin: 14mm; }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #202223; background: #fff; }
.slip { padding: 8px 0 24px; break-after: page; page-break-after: always; }
.slip:last-child { break-after: auto; page-break-after: auto; }
.slip-head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #202223; padding-bottom: 12px; }
.slip-head h1, .slip-head h2 { margin: 0; font-size: 20px; }
.logo { max-height: 56px; max-width: 220px; }
.slip-title { text-align: right; } .slip-title p { margin: 4px 0 0; }
.cols { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin: 16px 0; }
h3 { margin: 0 0 4px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #6d7175; }
.cols p { margin: 0 0 6px; }
.note { border-left: 3px solid #c9cccf; padding: 4px 10px; margin: 8px 0; }
.banner { background: #fff4f4; border: 1px solid #d72c0d; color: #8e1f0b; padding: 8px 12px; font-weight: 600; }
table { width: 100%; border-collapse: collapse; margin-top: 12px; }
th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #e1e3e5; }
th { font-size: 12px; text-transform: uppercase; color: #6d7175; }
.qty { text-align: right; width: 90px; } .muted { color: #6d7175; }
footer { margin-top: 24px; font-size: 12px; color: #6d7175; }
.skipped { padding: 16px; color: #6d7175; }
@media screen { body { max-width: 820px; margin: 0 auto; padding: 16px; } .slip { border-bottom: 1px dashed #c9cccf; } }
`;

/** The page's policy: no script, no object, no font, no frame, no form, no base; images from this server (the shop's own files) and inline, and from the shop's media origins when the deployment has any. */
export const pageCsp = (origins: readonly string[] = []) =>
  ["default-src 'none'", "style-src 'unsafe-inline'", `img-src ${["'self'", "data:", ...origins].join(" ")}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join("; ");

// ---- the template ---------------------------------------------------------------------------------------

export type TemplateView = { body: string; isDefault: boolean; version: number; defaultBody: string };

export async function templateOf(db: Queryable, orgId: string): Promise<TemplateView> {
  const [row] = await db.select().from(packingSlipTemplates).where(eq(packingSlipTemplates.orgId, orgId));
  return { body: row?.body ?? DEFAULT_TEMPLATE, isDefault: !row, version: row?.version ?? 0, defaultBody: DEFAULT_TEMPLATE };
}

const SAMPLE = {
  shop: { name: "Sample shop", email: "shop@example.com", logo_url: "" },
  order: { name: "#1001", number: 1001, created_at: "2026-01-01T00:00:00.000Z", email: "buyer@example.com", phone: "", note: "", delivery_method: "SHIPPING", delivery_instructions: "",
    shipping_address: { name: "Ada Lovelace", address1: "1 Main St", city: "Toronto", province_code: "ON", zip: "M5V 1A1", country_code: "CA" }, shipping_method: { title: "Standard", kind: "shipping" } },
  location: { name: "Warehouse", address: { address1: "2 Dock Rd", city: "Toronto", province_code: "ON", zip: "M5V 2T6", country_code: "CA" } },
  fulfillment_order: { id: null, status: "open", delivery_method: "SHIPPING", on_hold: false },
  line_items: [{ title: "Sample item", variant_title: "Large", sku: "SAMPLE-1", quantity: 2 }],
  printed_at: "2026-01-01T00:00:00.000Z",
};

/** Parses and trial-renders a template, so a template that cannot render is refused when it is saved and not when someone is printing. */
export async function checkTemplate(body: string): Promise<void> {
  try {
    await engine.render(engine.parse(body), SAMPLE);
  } catch (error) {
    throw new UserError(400, `The template does not render: ${(error as Error).message.split("\n")[0]}`, { field: "body", code: "INVALID" });
  }
}

export function templateInput(raw: unknown): string {
  const body = (raw as { body?: unknown } | null)?.body;
  if (typeof body !== "string" || !body.trim()) throw new UserError(400, "body must be a Liquid template", { field: "body", code: "INVALID" });
  // A NUL cannot be stored in text, and no slip needs one.
  if (body.includes("\u0000")) throw new UserError(422, "body must not contain a NUL character", { field: "body", code: "INVALID" });
  if (body.length > MAX_TEMPLATE_CHARS) throw new UserError(400, `body is longer than ${MAX_TEMPLATE_CHARS} characters`, { field: "body", code: "INVALID" });
  return body;
}

export async function setTemplate(tx: Tx, orgId: string, body: string, expected: number | null): Promise<{ template: TemplateView }> {
  await checkTemplate(body);
  const [current] = await tx.select().from(packingSlipTemplates).where(eq(packingSlipTemplates.orgId, orgId)).for("update");
  if (expected !== null && (current?.version ?? 0) !== expected) throw new UserError(409, `Version conflict. The current version is ${current?.version ?? 0}`, { field: "expectedVersion", code: "INVALID" });
  await tx.insert(packingSlipTemplates).values({ orgId, body }).onConflictDoUpdate({
    target: packingSlipTemplates.orgId, set: { body, updatedAt: sql`now()`, version: sql`${packingSlipTemplates.version} + 1` },
  });
  await queueEvent(tx, orgId, "packing_slip_template/update", { reset: false, version: (current?.version ?? 0) + 1 });
  return { template: await templateOf(tx, orgId) };
}

export async function resetTemplate(tx: Tx, orgId: string): Promise<{ template: TemplateView }> {
  const removed = await tx.delete(packingSlipTemplates).where(eq(packingSlipTemplates.orgId, orgId)).returning({ version: packingSlipTemplates.version });
  if (removed.length) await queueEvent(tx, orgId, "packing_slip_template/update", { reset: true, version: 0 });
  return { template: await templateOf(tx, orgId) };
}

// ---- slips -----------------------------------------------------------------------------------------------

type SlipContext = typeof SAMPLE;

/** An address as the template sees it, whichever way it was stored: Stripe's (line1, state, postal_code, country), Shopify's (address1, provinceCode, zip, countryCode) or ours (snake case). */
function addressOf(raw: Record<string, unknown> | null | undefined): Record<string, string> {
  const a = raw ?? {};
  const nested = (a.address && typeof a.address === "object" ? a.address : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const source of [a, nested]) for (const k of keys) if (typeof source[k] === "string" && source[k]) return source[k] as string;
    return "";
  };
  return {
    name: pick("name") || [pick("firstName", "first_name"), pick("lastName", "last_name")].filter(Boolean).join(" "), company: pick("company"),
    address1: pick("address1", "line1"), address2: pick("address2", "line2"), city: pick("city"),
    province_code: pick("provinceCode", "province_code", "state", "province"), zip: pick("zip", "postal_code", "postalCode"), country_code: pick("countryCode", "country_code", "country"), phone: pick("phone"),
  };
}

/** One context for each fulfilment order of an order that still has something to pack (not closed, not cancelled), or none. */
export async function slipContexts(db: Queryable, orgId: string, ref: string, only?: string | null, policy: SlipImagePolicy = { orgId, origins: [] }): Promise<SlipContext[]> {
  const order = await findOrder(db, orgId, ref);
  const [[shop], fos] = await Promise.all([
    db.select({ name: shops.name, contactEmail: shops.contactEmail, logo: shops.brandLogoUrl }).from(shops).where(eq(shops.orgId, orgId)),
    fulfillmentOrdersOf(db, order),
  ]);
  const out: SlipContext[] = [];
  for (const fo of fos) {
    if (only && fo.id !== only) continue;
    if (fo.status === "closed" || fo.status === "cancelled") continue;
    const lines = fo.lineItems.filter((l) => l.requiresShipping && l.remainingQuantity > 0);
    if (!lines.length) continue;
    const [loc] = await db.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, fo.locationId)));
    const method = (order.shippingMethod ?? {}) as { title?: string; kind?: string };
    out.push({
      // A logo on another host is not printed: the template falls back to the shop's name (the page may only load the shop's own images).
      shop: { name: shop?.name ?? "", email: shop?.contactEmail ?? "", logo_url: shopImageUrl(shop?.logo ?? "", policy) ?? "" },
      order: {
        name: `#${order.number}`, number: order.number, created_at: order.placedAt?.toISOString() ?? order.createdAt.toISOString(), email: order.email ?? "", phone: order.phone ?? "", note: order.note ?? "",
        delivery_method: fo.deliveryMethod, delivery_instructions: fo.deliveryMethod === "LOCAL" ? (await deliveryInstructions(db, orgId, fo.locationId)) ?? "" : "",
        shipping_address: addressOf(order.shippingAddress as Record<string, unknown> | null) as never, shipping_method: { title: method.title ?? "", kind: method.kind ?? "shipping" },
      },
      location: { name: loc?.name ?? "", address: addressOf(loc?.address) as never },
      fulfillment_order: { id: fo.id as never, status: fo.status, delivery_method: fo.deliveryMethod, on_hold: fo.status === "on_hold" },
      line_items: lines.map((l) => ({ title: l.title, variant_title: l.variantTitle ?? "", sku: l.sku ?? "", quantity: l.remainingQuantity })),
      printed_at: new Date().toISOString(),
    });
  }
  return out;
}

export const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body>${body}</body></html>`;

/** One printable page holding the slips of every order given, in the order given. An order with nothing left to pack is named at the end of its place, not skipped silently. */
export async function renderSlips(db: Queryable, orgId: string, refs: string[], only?: string | null, mediaOrigins: readonly string[] = []): Promise<{ html: string; slips: number; skipped: string[] }> {
  if (!refs.length) throw new UserError(400, "give at least one order", { field: "orders", code: "INVALID" });
  if (refs.length > MAX_SLIPS) throw new UserError(400, `print at most ${MAX_SLIPS} orders at a time`, { field: "orders", code: "INVALID" });
  const policy: SlipImagePolicy = { orgId, origins: mediaOrigins };
  const template = engine.parse((await templateOf(db, orgId)).body);
  const parts: string[] = [];
  const skipped: string[] = [];
  let slips = 0;
  for (const ref of refs) {
    const contexts = await slipContexts(db, orgId, ref, only, policy);
    if (!contexts.length) {
      const order = await findOrder(db, orgId, ref);
      skipped.push(`#${order.number}`);
      parts.push(`<section class="slip skipped">Order #${order.number}: nothing left to pack.</section>`);
      continue;
    }
    for (const context of contexts) {
      try { parts.push(sanitizeSlipHtml(await engine.render(template, context), policy)); } catch (error) {
        throw new UserError(409, `The shop's packing slip template did not render for ${context.order.name}: ${(error as Error).message.split("\n")[0]}`, { field: "body", code: "INVALID" });
      }
      slips++;
    }
  }
  return { html: page(refs.length === 1 ? "Packing slip" : `Packing slips (${refs.length} orders)`, parts.join("\n")), slips, skipped };
}
