// The event catalogue: every topic the outbox carries (cm__outbox.topic), with the JSON Schema of its payload. An app or an agent reads it at
// GET /admin/v1/orgs/:orgId/events/catalogue to know what it may subscribe to and what each delivery holds.
//
// It is tied to the code that emits the topics two ways, both run by `pnpm test` (catalogue.test.ts):
//   * a scan of the source finds every topic literal an emitter writes, and fails when one is missing here (or here and not emitted anywhere);
//   * real writes run through the admin API and each payload they queue is validated against its schema here.
// A topic is Shopify's where Shopify has one (`products/update`); the rest are `<area>/<verb>`. Payload shapes follow what Shopify sends where the
// resource exists there (the REST webhook payloads), and are Archway's own where it does not.
import type { Schema } from "./schema.ts";
import { arr, bool, int, nullableStr, obj, personal, str } from "./schema.ts";
import { moduleTopics } from "../modules/registry.ts";

export type TopicDef = {
  /** What happened, in one sentence. */
  description: string;
  /** The governed actions whose execution queues this topic (empty for a topic the shopper's own requests queue). */
  emittedBy: string[];
  /** `reserved`: nothing queues it yet; the consumers (server-side events) and the catalogue are ready for the day something does. */
  status: "emitted" | "reserved";
  payload: Schema;
};

const resource = (what: string): Schema => obj({
  id: int(`The ${what}'s numeric id`), handle: str(), title: str(), admin_graphql_api_id: str("gid://shopify/…"),
});
const editorial = (what: "page" | "blog" | "article"): Schema => obj({
  ...resource(what).properties,
  ...(what === "article" ? { blog_handle: nullableStr("The public parent blog's handle") } : {}),
}, ["id"]);
const discount = obj({ id: str(), method: str(), code: nullableStr(), title: str(), kind: str(), class: str(), active: bool() });
const redeemCode = obj({ id: str("the discount"), method: str(), redeemCode: obj({ id: str(), code: str() }, ["id", "code"]) }, ["id", "redeemCode"]);
const zone = (extra: Record<string, Schema> = {}) => obj({ id: str(), name: str(), countries: arr(str()), regions: arr(str()), ...extra }, ["id", "name"]);
const rate = (extra: Record<string, Schema> = {}) => obj({ id: str(), zoneId: nullableStr("null for a pickup rate"), name: str(), kind: str(), amountMinor: str("minor units, as a string"), ...extra }, ["id", "zoneId", "name"]);
const scheduled = obj({ id: str(), variantId: str(), priceMinor: str(), startsAt: str(), endsAt: nullableStr() });
const customer = (extra: Record<string, Schema> = {}): Schema => ({
  ...obj({
    id: int(), admin_graphql_api_id: str(), email: personal(nullableStr()), first_name: personal(nullableStr()), last_name: personal(nullableStr()), phone: personal(nullableStr()), accepts_marketing: bool(),
    tags: str(), note: personal(nullableStr()), tax_exempt: bool(), tax_exemptions: arr(str()), state: str("disabled, invited, enabled or declined"), sms_marketing_consent: { type: ["object", "null"] }, marketing_consent_source: nullableStr(), marketing_consent_updated_at: nullableStr(), verified_email: bool(), created_at: str(), updated_at: str(), ...extra,
  }, ["id", "admin_graphql_api_id", "email", "accepts_marketing", "created_at", "updated_at"]),
});
const address = obj({
  id: int(), admin_graphql_api_id: str(), customer_id: int(), default: bool(), first_name: personal(nullableStr()), last_name: personal(nullableStr()), company: personal(nullableStr()), address1: personal(nullableStr()),
  address2: personal(nullableStr()), city: personal(nullableStr()), province_code: personal(nullableStr()), country_code: personal(nullableStr()), zip: personal(nullableStr()), phone: personal(nullableStr()),
}, ["id", "admin_graphql_api_id", "customer_id"]);
const customerRef = obj({ id: int(), admin_graphql_api_id: str() });
const metaobject = obj({ id: str(), handle: str(), type: str(), display_name: nullableStr(), updated_at: str() });
const metafieldDefinition = obj({ id: int(), admin_graphql_api_id: str(), owner_type: str(), namespace: str(), key: str(), name: str(), type: str() });
const metaobjectDefinition = obj({ id: str(), type: str(), name: str(), updated_at: str() });
const redirect = obj({ id: int(), path: str(), target: str(), admin_graphql_api_id: str() });
const appFields = { id: str("gid://shopify/App/…"), title: str(), handle: str(), kind: str("custom or oauth"), client_id: str() };
const shopShape = obj({
  id: int("the shop's numeric id"), name: str(), email: nullableStr(), domain: nullableStr(), myshopify_domain: nullableStr(), currency: str(), country_code: nullableStr(),
  iana_timezone: nullableStr(), created_at: str(), updated_at: str(),
}, ["name", "currency"]);
const appShape = obj(appFields);
const subscription = obj({ id: str(), topic: str(), callbackUrl: personal(str("the subscription's address, which can carry a token")) });
const market = obj({
  id: str(), admin_graphql_api_id: str("gid://shopify/Market/…"), handle: str(), name: str(), enabled: bool(), primary: bool(), currency: str(),
  countries: arr(str()), updated_at: str(),
}, ["id", "handle", "name", "currency"]);
/** A Stripe payout of the shop's balance (src/finance/sync.ts), in the fields of Shopify's REST Payout resource. */
const payout = obj({
  id: int("the payout's numeric id"), admin_graphql_api_id: str("gid://shopify/ShopifyPaymentsPayout/…"), stripe_payout_id: str(),
  status: str("scheduled, in_transit, paid, failed or canceled"), date: str("the arrival date, YYYY-MM-DD"), currency: str(), amount: str("a decimal amount"), issued_at: str(),
});
const exchangeRate = obj({ id: str(), base_currency: str(), quote_currency: str(), rate: str("a decimal"), source: str(), fetched_at: str() });
/** Set on every row the Shopify importer queues: the record was imported, so nothing is mailed about it. */
const imported = bool("true when the Shopify importer queued it");
/** An order as the orders/* webhooks carry it (src/orders/common.ts orderPayload). */
const orderFields = {
  id: int("the order's numeric id"), admin_graphql_api_id: str(), name: str("#1001"), order_number: int(), email: personal(str()), financial_status: str(),
  fulfillment_status: nullableStr("null while unfulfilled"), cancelled_at: nullableStr(), cancel_reason: nullableStr(), tags: str("comma separated"),
  note: personal(nullableStr()), currency: str(), total_price: str("a decimal amount"), updated_at: str(),
};
const orderAgentFields = {
  source: nullableStr("agent channel (ucp or acp) when placed by an agent"),
  source_name: str("order channel (ucp or acp) when placed by an agent"),
  agent_profile_url: nullableStr("calling agent's profile URL when placed by an agent"),
};
const order = (extra: Record<string, Schema> = {}) => obj({ ...orderFields, ...orderAgentFields, ...extra }, Object.keys(orderFields));
const editLine = obj({ id: str(), variant_id: nullableStr(), title: str(), quantity: int(), delta: int("units added, or taken off when negative") });
const fulfillmentLine = obj({ id: str(), variant_id: nullableStr(), title: str(), variant_title: nullableStr(), sku: nullableStr(), quantity: int() });
/** src/fulfillment/service.ts fulfillmentPayload. */
const fulfillment = obj({
  id: { type: ["integer", "null"] }, admin_graphql_api_id: nullableStr(), fulfillmentId: str(), order_id: int(), order_number: int(), name: str("#1001.1"),
  status: str(), shipment_status: nullableStr(), service: str(), location_id: nullableStr(), tracking_company: nullableStr(), tracking_number: nullableStr(),
  tracking_numbers: arr(str()), tracking_url: nullableStr(), tracking_urls: arr(str()), notify_customer: bool(), created_at: str(), updated_at: str(),
  line_items: arr(fulfillmentLine), trackingChanged: bool(), statusChanged: bool(), pickupReady: bool(), shipmentStatusChanged: nullableStr("the shipment status an event moved it to"), shipmentEmail: nullableStr("out_for_delivery or delivered: the customer is mailed"),
}, ["id", "fulfillmentId", "order_id", "status", "line_items"]);
const fulfillmentOrderWire = obj({
  id: int(), admin_graphql_api_id: str(), fulfillmentOrderId: str(), order_id: int(), assigned_location_id: str(), status: str("open, in_progress, on_hold, scheduled, closed, incomplete or cancelled"),
  request_status: str(), supported_actions: arr(str()), fulfill_at: nullableStr(), line_items: arr(obj({ id: str(), quantity: int(), fulfillable_quantity: int() }, ["id", "quantity"])),
  fulfillment_holds: arr(obj({ id: str(), reason: str(), handle: str() }, ["id", "reason"])), created_at: str(), updated_at: str(),
}, ["id", "order_id", "status", "line_items"]);
/** The `fulfillment_orders/*` webhook payload (Shopify's: the fulfilment order under `fulfillment_order`). */
const fulfillmentOrderEvent = (extra: Record<string, Schema> = {}): Schema => obj({ fulfillment_order: fulfillmentOrderWire, ...extra }, ["fulfillment_order"]);
const draftOrder = obj({
  id: int(), admin_graphql_api_id: str(), name: str("#D1"), status: str(), email: personal(nullableStr()), currency: str(), total_price: str(),
  total_tax: str("a decimal amount; 0 when the draft or its customer is tax exempt"), tax_exempt: bool("the draft's own exemption"), taxes_included: bool(), tags: str(),
  note: personal(nullableStr()), order_id: nullableStr("the order it became, once completed"), invoice_url: personal(nullableStr("a link that opens the buyer's payment page")), updated_at: str(),
}, ["id", "admin_graphql_api_id", "name"]);
const giftCard = obj({
  id: int(), admin_graphql_api_id: str(), last_characters: str("the code's last four characters; the code itself is never sent"), currency: str(),
  initial_value: str(), balance: str(), note: personal(nullableStr()), expires_on: nullableStr(), disabled_at: nullableStr(), created_at: str(), updated_at: str(),
});
const moneySet = obj({ shop_money: obj({ amount: str(), currency_code: str() }), presentment_money: obj({ amount: str(), currency_code: str() }) });
const returnLine = obj({
  id: str(), line_item_id: str(), quantity: int(), return_reason: str(), customer_note: personal(nullableStr()), processed_quantity: int(), restocked_quantity: int(),
});
const feeChange = obj({ admin_graphql_api_id: str(), before_minor: str(), after_minor: nullableStr() });
const feeChanges = obj({ updates: arr(feeChange), removals: arr(feeChange) });
const returnShape = obj({
  id: int(), admin_graphql_api_id: str(), name: str(), status: str(), order_id: int(), order_name: str(), order_admin_graphql_api_id: str(),
  requested_at: str(), approved_at: nullableStr(), closed_at: nullableStr(), updated_at: str(),
  decline: { type: ["object", "null"], properties: { reason: str(), note: personal(nullableStr()) } }, return_line_items: arr(returnLine),
});
const bundle = obj({ id: int(), admin_graphql_api_id: str(), title: str(), handle: str(), variant_ids: arr(str()) });
const location = obj({ id: str(), name: str(), active: bool(), fulfillsOnlineOrders: bool(), address: { type: "object" } });
const inventoryLevel = obj({
  admin_graphql_api_id: str(), inventory_item_id: str(), variant_id: int(), location_id: str(), on_hand: int("Shopify's on_hand: available, committed and reserved plus the unavailable states"),
  available: int(), incoming: int(), unavailable: obj({ damaged: int(), quality_control: int(), safety_stock: int(), other: int(), total: int() }), updated_at: str(),
});
const importJob = obj({ id: str(), mode: str(), status: str(), dryRun: bool(), stage: str(), completed: int(), total: { type: ["integer", "null"] } });
const transferLine = obj({ id: str(), inventoryItemId: str(), totalQuantity: int(), shippedQuantity: int(), receivedQuantity: int(), rejectedQuantity: int() }, ["id", "inventoryItemId", "totalQuantity"]);
const transfer = obj({
  id: str(), name: str(), number: int(), status: str(), version: int(), originLocationId: str(), destinationLocationId: str(), referenceName: nullableStr(),
  note: personal(nullableStr()), tags: arr(str()), totalQuantity: int(), receivedQuantity: int(), dateCreated: str(), shippedAt: nullableStr(), completedAt: nullableStr(),
  lineItems: arr(transferLine),
}, ["id", "name", "number", "status", "lineItems"]);
const shipmentLine = obj({
  id: str(), inventoryItemId: str(), quantity: int(), acceptedQuantity: int(), rejectedQuantity: int(), damagedQuantity: int(), qualityControlQuantity: int(),
}, ["id", "inventoryItemId", "quantity"]);
const shipment = obj({
  id: str(), transferId: str(), version: int(), barcode: nullableStr(), status: str(), trackingNumber: nullableStr(), trackingCompany: nullableStr(), trackingUrl: nullableStr(), estimatedArrivalAt: nullableStr(),
  shippedAt: nullableStr(), receivedAt: nullableStr(), createdAt: str(), totalQuantity: int(), receivedQuantity: int(), lines: arr(shipmentLine),
}, ["id", "transferId", "status", "lines"]);
const purchaseOrder = obj({
  id: str(), name: str(), number: int(), status: str(), version: int(), supplierName: str(), destinationLocationId: str(), currencyCode: str(), expectedDate: nullableStr("YYYY-MM-DD"),
  lineItems: int("how many lines the order has"), totalQuantity: int(), receivedQuantity: int(),
}, ["id", "name", "number", "status", "supplierName", "destinationLocationId", "lineItems"]);
const policy = obj({ interval: str(), interval_count: int() });
const sellingPlanGroup = obj({
  id: int(), admin_graphql_api_id: str(), name: str(), app_id: nullableStr(), options: arr(str()), product_ids: arr(str()), variant_ids: arr(str()),
  selling_plans: arr(obj({
    id: int(), admin_graphql_api_id: str(), name: str(), description: nullableStr(), options: arr(str()), billing_policy: policy, delivery_policy: policy,
    pricing_policies: arr(obj({ adjustment_type: str(), adjustment_value: str() })),
  })),
}, ["id", "admin_graphql_api_id"]);
const contract = obj({
  id: int(), admin_graphql_api_id: str(), status: str(), currency: str(), customer_id: str(), origin_order_id: str(), next_billing_date: nullableStr(),
  last_payment_status: nullableStr(), billing_policy: policy, delivery_policy: policy, updated_at: str(),
  lines: arr(obj({ variant_id: str(), selling_plan_id: str(), title: str(), quantity: int(), price: str() })),
});
const billingCycle = obj({
  subscription_contract_id: int(), cycle_start_at: str(), cycle_end_at: str(), cycle_index: int(), contract_edit: { type: ["object", "null"] },
  billing_attempt_expected_date: str(), skipped: bool(), edited: bool(),
});
const billingAttempt = obj({
  id: str(), subscription_contract_id: int(), ready: bool(), order_id: nullableStr(), invoice_id: nullableStr(), currency: str(), amount_minor: str(),
  error_code: nullableStr(), error_message: nullableStr(), completed_at: str(),
});
/** A saved card. The outbox row names it; the body a subscriber gets is Shopify's (src/events/shopify/accounts.ts), with the instrument's fields below. */
const paymentMethod = obj({
  id: str("the card's uuid"), admin_graphql_api_id: str("gid://shopify/CustomerPaymentMethod/…"), customer_id: int(), admin_graphql_api_customer_id: str(),
  instrument_type: str("CustomerCreditCard"), resource_type: str(),
  payment_instrument: obj({ last_digits: str(), month: int(), year: int(), name: personal(nullableStr("the name on the card")), brand: str() }),
}, ["id", "admin_graphql_api_id", "customer_id", "admin_graphql_api_customer_id"]);
const shopFunction = obj({
  id: str(), handle: str(), title: personal(str()), apiType: str(), apiVersion: personal(str()), target: str(),
  wasmSha256: str(), wasmSizeBytes: int(), discountClasses: arr(str()), enabled: bool(), startsAt: nullableStr(), endsAt: nullableStr(),
  version: int(), updatedAt: str(),
});

const e = (description: string, emittedBy: string[], payload: Schema, status: TopicDef["status"] = "emitted"): TopicDef => ({ description, emittedBy, status, payload });

const coreCatalogue = {
  "products/create": e("A product was created, became active, or went on sale at its scheduled publish time.", ["cm.product.create", "cm.product.duplicate", "cm.product.update", "cm.product.bulk_status", "cm.product.bulk_edit"], resource("product")),
  "products/update": e("A product, its variants, stock, metafields or collection membership changed.", ["cm.product.update", "cm.product.bulk_status", "cm.product.bulk_edit", "cm.tags.bulk_update", "cm.product_options.set", "cm.product_options.edit", "cm.variant.create", "cm.variant.update", "cm.product_media.reorder", "cm.variant.append_media", "cm.variant.detach_media", "cm.variant.bulk_create", "cm.variant.bulk_delete", "cm.variant.bulk_reorder", "cm.inventory.item_update", "cm.price.set", "cm.inventory.set", "cm.collection.update", "cm.metafield.set", "cm.metafield.delete"], resource("product")),
  "products/delete": e("A product was deleted, or left the active catalogue.", ["cm.product.delete", "cm.product.update", "cm.product.bulk_status", "cm.product.bulk_edit"], resource("product")),
  "collections/create": e("A collection was created.", ["cm.collection.create", "cm.collection.duplicate"], resource("collection")),
  "collections/update": e("A collection, its rules or its membership changed, or it went live at its scheduled publish time.", ["cm.collection.update", "cm.collection.set_rules", "cm.collection.reorder_products", "cm.collection.resync", "cm.metafield.set", "cm.metafield.delete"], resource("collection")),
  "product_publications/update": e("A product was published or unpublished on a sales channel.", ["cm.channel.publish"], obj({ product_id: int(), admin_graphql_api_id: str("gid://shopify/Product/…"), channel: str("the channel's handle"), published: bool() }, ["product_id", "channel", "published"])),
  "collection_publications/update": e("A collection was published or unpublished on a sales channel.", ["cm.channel.publish"], obj({ collection_id: int(), admin_graphql_api_id: str("gid://shopify/Collection/…"), channel: str("the channel's handle"), published: bool() }, ["collection_id", "channel", "published"])),
  "collections/delete": e("A collection was deleted.", ["cm.collection.delete"], resource("collection")),
  "pages/create": e("A page was created.", ["cm.page.create"], editorial("page")),
  "content/preview": e("An editor issued a document preview.", ["cm.content.preview"], obj({ kind: str(), id: str(), expiresAt: str() })),
  "pages/update": e("A page changed, was published or unpublished, went live at its scheduled publish time, or its sections changed.", ["cm.page.update", "cm.content.publish", "cm.content.unpublish", "cm.landing_page.set_sections", "cm.metafield.set", "cm.metafield.delete"], editorial("page")),
  "pages/delete": e("A page was deleted.", ["cm.page.delete"], editorial("page")),
  "blogs/update": e("A blog changed publication or content (by an edit or a Shopify import), or went live at its scheduled publish time.", ["cm.blog.update", "cm.blog.publish", "cm.blog.unpublish", "cm.import.upsert_record"], editorial("blog")),
  "blogs/delete": e("A blog was deleted.", ["cm.blog.delete"], editorial("blog")),
  "blogs/create": e("A blog was created.", ["cm.blog.create"], editorial("blog")),
  "articles/create": e("An article was created.", ["cm.article.create"], editorial("article")),
  "articles/update": e("An article changed publication or content (by an edit or a Shopify import), or a scheduled article went live: its publish time passed (queued once, by /internal/cron/publish-scheduled, so the storefront revalidates it).", ["cm.article.update", "cm.article.publish", "cm.article.unpublish", "cm.import.upsert_record"], editorial("article")),
  "articles/delete": e("An article was deleted, alone or with its blog.", ["cm.article.delete", "cm.blog.delete"], editorial("article")),
  "staff_preferences/set": e("A staff member saved a preference (a saved view).", ["cm.staff_preference.set"], obj({ principal_id: str(), key: str(), version: int() })),
  "staff_preferences/delete": e("A staff member removed a preference.", ["cm.staff_preference.delete"], obj({ principal_id: str(), key: str() })),
  "keys/mint": e("A key was minted. The secret is never in the event.", ["cm.key.mint"], obj({ key_id: str(), kind: str(), role: str(), display: personal(str("the staff member's or the agent's name, as the owner typed it")), on_behalf_of: nullableStr(), expires_at: nullableStr(), permission_mode: str("legacy_all or scoped"), scopes: arr(str()) }, ["key_id", "kind", "role", "display", "on_behalf_of", "expires_at"])),
  "approvals/close": e("An owner ended a request that Base held, here, with a reason. Base was told nothing.", ["cm.approval.close"], obj({ request_id: str(), action: str(), previous_status: str(), reason: personal(str("what the owner wrote")), outbox_closed: bool() })),
  "approvals/refund_reservation_release": e("An owner matched settled Stripe refunds to a closed Base refund reservation.", ["cm.approval.release_refund_reservation"], obj({ request_id: str(), order_id: str(), refund_ids: arr(str()), released_minor: str(), reason: personal(str("what the owner wrote")) })),
  "orders/line_tax_review_cleared": e("A person said what tax a line's original sale holds, with a reason; edits and returns of the line may go on.", ["cm.order.clear_line_tax_review"], obj({ order_id: str(), line_id: str(), tax_minor: str(), recorded_tax_minor: str(), corrected_from_minor: str("the figure set by hand before, when this clear corrects it"), reason: personal(str("what the person wrote")), cleared_by: personal(str("who cleared it")) }, ["order_id", "line_id", "tax_minor", "recorded_tax_minor", "reason", "cleared_by"])),
  "keys/access_set": e("A staff key's access changed: its permission mode and the resource scopes a scoped key is limited to.", ["cm.key.access_set"], obj({ key_id: str(), permission_mode: str("legacy_all or scoped"), scopes: arr(str()), display: personal(str("the key's name, as the owner typed it")) })),
  "keys/revoke": e("A key, and the agent keys acting for it, were revoked.", ["cm.key.revoke"], obj({ key_id: str(), display: personal(str("the key's name, as the owner typed it")), revoked: int() })),
  "menus/create": e("A navigation menu was created.", ["cm.menu.create"], resource("menu")),
  "menus/update": e("A navigation menu changed.", ["cm.menu.update"], resource("menu")),
  "menus/delete": e("A navigation menu was deleted.", ["cm.menu.delete"], resource("menu")),
  "redirects/create": e("A URL redirect was created.", ["cm.redirect.create", "cm.page.update", "cm.content.publish", "cm.content.unpublish", "cm.page.delete", "cm.blog.update", "cm.blog.publish", "cm.blog.unpublish", "cm.blog.delete", "cm.article.update", "cm.article.publish", "cm.article.unpublish", "cm.article.delete"], redirect),
  "redirects/update": e("A URL redirect changed.", ["cm.redirect.update"], redirect),
  "redirects/delete": e("A URL redirect was deleted.", ["cm.redirect.delete", "cm.redirect.bulk_delete"], redirect),
  "metafield_definitions/create": e("A metafield definition was created.", ["cm.metafield_definition.create"], metafieldDefinition),
  "metafield_definitions/update": e("A metafield definition changed.", ["cm.metafield_definition.update", "cm.metafield_definition.pin", "cm.metafield_definition.unpin"], metafieldDefinition),
  "metafield_definitions/delete": e("A metafield definition was deleted.", ["cm.metafield_definition.delete"], metafieldDefinition),
  "metaobject_definitions/create": e("A metaobject definition was created.", ["cm.metaobject_definition.create"], metaobjectDefinition),
  "metaobject_definitions/update": e("A metaobject definition changed.", ["cm.metaobject_definition.update"], metaobjectDefinition),
  "metaobject_definitions/delete": e("A metaobject definition was deleted.", ["cm.metaobject_definition.delete"], metaobjectDefinition),
  "metaobjects/create": e("A metaobject (a content section among them) was created.", ["cm.metaobject.create", "cm.metaobject.upsert", "cm.content.unpublish"], metaobject),
  "metaobjects/update": e("A metaobject changed.", ["cm.metaobject.update", "cm.metaobject.upsert", "cm.content.publish", "cm.content.unpublish"], metaobject),
  "metaobjects/delete": e("A metaobject was deleted.", ["cm.metaobject.delete"], metaobject),
  "staff_notifications/new_order": e("A staff new-order notification was queued.", [], obj({ id: str("the order's numeric id") })),
  "staff_notifications/webhook_removed": e("A webhook subscription was removed because its address kept failing or said it is gone; one row per recipient, which the e-mail sender reads.", [], obj({
    id: int("the subscription's numeric id"), admin_graphql_api_id: str(), topic: str(), address: personal(str("the subscription's address, which can carry a token")), reason: str(),
  })),
  "locations/create": e("An inventory location was created, by staff, by a Shopify import, or with a fulfilment service.", ["cm.location.create", "cm.import.upsert_record", "cm.fulfillment_service.create"], location),
  "locations/update": e("An inventory location changed, was activated, or became or stopped being the default.", ["cm.location.update", "cm.location.activate", "cm.location.set_default", "cm.metafield.set", "cm.metafield.delete", "cm.fulfillment_service.update"], location),
  "locations/deactivate": e("An inventory location was deactivated, or its fulfilment service was removed.", ["cm.location.deactivate", "cm.fulfillment_service.delete"], location),
  "orders/comment_added": e("A staff member added a timeline comment.", ["cm.order.comment_add"], obj({ id: str(), comment_id: str() })),
  "orders/create": e("An order was created.", [], {
    ...order(),
    properties: {
      ...order().properties, id: { type: ["integer", "string"] }, number: int(), totalMinor: str(),
      created_at: str(), processed_at: str(), imported, subscriptionContractId: int(),
      checkout_experiments: { type: "object", additionalProperties: str("Variant key chosen for this experiment") },
      line_items: arr(obj({
        id: str(), product_id: { type: ["integer", "null"] }, variant_id: { type: ["integer", "null"] },
        title: str(), variant_title: str(), sku: nullableStr(), quantity: int(), price: str(), total_discount: str(), requires_shipping: bool(),
      })),
    },
    required: [...Object.keys(orderFields), "line_items"],
  }),
  "orders/paid": e("An order became paid: its payment cleared at checkout, a delayed payment succeeded, a draft order's payment link was paid, a manual payment settled the order, a renewal's invoice was paid, or an order with nothing to pay was made. Queued once per order, in Shopify's order shape (`number` and `totalMinor` are `orders/create`'s names for the same facts).", ["cm.draft_order.complete", "cm.order.mark_as_paid", "cm.orders.capture", "cm.fulfillment.create"], order({
    email: nullableStr(), number: { type: ["integer", "string"] }, totalMinor: str("minor units, as a string"), paid_at: str(), transaction_id: str(), payment_gateway_names: arr(str()),
    payment_minor: str("Amount received in this payment, in minor units"),
    separate_payment: bool("Payment settled separately from order placement"),
    async_payment: bool("An asynchronous checkout payment succeeded"),
  })),
  "refunds/create": e("A refund was created without errors, independent from the movement of money (Shopify's REFUNDS_CREATE): once per refund, whatever its payments' status. A refund that paid back several tenders is one event whose transactions hold every part. The row names the order (id) and the refund (refundId); the webhook body is Shopify's REST Refund, with numeric ids, rendered when it is sent. A row written before refundId names one Stripe refund (stripeRefundId) or gift card credit (giftCardRefundId). An imported refund (imported: true) is not mailed.", ["cm.payment.refund", "cm.order.import"], obj({
    id: str("the order's numeric id"), number: { type: ["integer", "string"] }, currency: str(), amountMinor: str("this refund, in minor units"),
    refundedMinor: str("the order's refunds that have not failed, this one included"), refundId: str("the refund: a governed refund request's id, or a cm__refunds row"),
    stripeRefundId: str("the Stripe refund of a refund paid back through one"), giftCardRefundId: str(), notify: bool("false when the shopper's refund email is suppressed"), imported,
  }, ["id", "number", "currency", "amountMinor", "refundedMinor"])),
  "disputes/create": e("A payment was disputed (a chargeback, or an inquiry that may become one). The shop's staff are emailed; the order is flagged until the dispute closes. `id` is Stripe's dispute id.", [], obj({
    id: str(), order_id: int("the order's numeric id"), order_number: int(), type: str("chargeback or inquiry"), currency: str(), amount: str("a decimal amount"), reason: str(),
    network_reason_code: nullableStr(), status: str("Stripe's status"), evidence_due_by: nullableStr(), evidence_sent_on: nullableStr(), finalized_on: nullableStr(), initiated_at: str(),
  }, ["id", "order_id", "type", "amount", "status"])),
  "disputes/update": e("A dispute changed status or deadline, or closed (won, lost, or an inquiry that ended). A lost one has booked a `dispute` payment transaction.", ["cm.finance.dispute_evidence.submit"], obj({
    id: str(), order_id: int("the order's numeric id"), order_number: int(), type: str("chargeback or inquiry"), currency: str(), amount: str("a decimal amount"), reason: str(),
    network_reason_code: nullableStr(), status: str("Stripe's status"), evidence_due_by: nullableStr(), evidence_sent_on: nullableStr(), finalized_on: nullableStr(), initiated_at: str(),
  }, ["id", "order_id", "type", "amount", "status"])),
  "fulfillment_orders/order_routing_complete": e("Queued once when an order first receives fulfilment orders. The payload carries the first fulfilment order.", [
    "cm.draft_order.complete", "cm.fulfillment.cancel", "cm.fulfillment.create", "cm.order.edit", "cm.order_edit.commit",
  ], fulfillmentOrderEvent()),
  "packing_slip_template/update": e("The shop's packing slip template was set or reset to the built-in one.", ["cm.packing_slip_template.set", "cm.packing_slip_template.reset"], obj({ reset: bool(), version: int() }, ["reset"])),
  "local_delivery/update": e("A location's local delivery settings or zones changed. Carries the settings and every zone as they are now.", ["cm.local_delivery.settings_set", "cm.local_delivery.zone_create", "cm.local_delivery.zone_update", "cm.local_delivery.zone_delete"], obj({
    location_id: str(), enabled: bool(), instructions: str(), zones: arr(obj({ id: str(), name: str(), kind: str(), country: str(), priceMinor: str(), active: bool() }, ["id", "name", "kind"])),
  }, ["location_id", "enabled", "zones"])),
  "fulfillment_orders/moved": e("A fulfilment order, or some of its lines, was moved to another location. The payload is the fulfilment order that received the lines; `original_fulfillment_order` is the one they left.", ["cm.fulfillment_order.move"], fulfillmentOrderEvent({
    original_fulfillment_order: fulfillmentOrderWire, original_fulfillment_order_id: int(), moved_by: str(), forced: bool(), source_location_id: str(), destination_location_id: str(),
  })),
  "fulfillment_orders/placed_on_hold": e("A fulfilment order was put on hold; it cannot be fulfilled until released.", ["cm.fulfillment_order.hold"], fulfillmentOrderEvent()),
  "fulfillment_orders/hold_released": e("A hold on a fulfilment order was released.", ["cm.fulfillment_order.release_hold"], fulfillmentOrderEvent({ released_holds: arr(str()) })),
  "fulfillment_orders/rescheduled": e("A fulfilment order's fulfil-at time was set.", ["cm.fulfillment_order.reschedule"], fulfillmentOrderEvent()),
  "fulfillment_orders/fulfillment_request_submitted": e("A merchant submitted a fulfilment order to its fulfilment service. Carries the fulfilment order before and after, and the merchant's request.", ["cm.fulfillment_order.submit_request"], obj({
    original_fulfillment_order: fulfillmentOrderWire, submitted_fulfillment_order: fulfillmentOrderWire,
    fulfillment_order_merchant_request: obj({ id: nullableStr(), kind: str("FULFILLMENT_REQUEST"), message: personal(nullableStr("the merchant's words to the service: they can say anything about the buyer")), request_options: obj({ notify_customer: bool() }), sent_at: str() }, ["kind"]),
  }, ["original_fulfillment_order", "submitted_fulfillment_order", "fulfillment_order_merchant_request"])),
  "fulfillment_orders/fulfillment_request_accepted": e("The fulfilment service accepted a fulfilment request.", ["cm.fulfillment_order.accept_request"], fulfillmentOrderEvent({ message: personal(nullableStr("the service's words: they can say anything about the buyer")), estimated_shipped_at: nullableStr() })),
  "fulfillment_orders/fulfillment_request_rejected": e("The fulfilment service rejected a fulfilment request; the merchant may submit it again.", ["cm.fulfillment_order.reject_request"], fulfillmentOrderEvent({ message: personal(nullableStr("the service's words: they can say anything about the buyer")), reason: nullableStr("Shopify's FulfillmentOrderRejectionReason") })),
  "fulfillment_orders/cancellation_request_submitted": e("The merchant asked the fulfilment service to cancel an accepted fulfilment request. Carries the fulfilment order and the merchant's request.", ["cm.fulfillment_order.submit_cancellation_request"], obj({
    fulfillment_order: fulfillmentOrderWire,
    fulfillment_order_merchant_request: obj({ id: nullableStr(), kind: str("CANCELLATION_REQUEST"), message: personal(nullableStr("the merchant's words to the service: they can say anything about the buyer")), request_options: obj({}), sent_at: str() }, ["kind"]),
  }, ["fulfillment_order", "fulfillment_order_merchant_request"])),
  "fulfillment_orders/cancellation_request_accepted": e("The fulfilment service accepted a cancellation request; the fulfilment order may be moved again.", ["cm.fulfillment_order.accept_cancellation_request"], fulfillmentOrderEvent({ message: personal(nullableStr("the service's words: they can say anything about the buyer")) })),
  "fulfillment_orders/cancellation_request_rejected": e("The fulfilment service rejected a cancellation request; it will fulfil the order.", ["cm.fulfillment_order.reject_cancellation_request"], fulfillmentOrderEvent({ message: personal(nullableStr("the service's words: they can say anything about the buyer")) })),
  "fulfillment_orders/fulfillment_service_failed_to_complete": e("The fulfilment service closed a fulfilment order as incomplete: it cannot ship what remains.", ["cm.fulfillment_order.close"], fulfillmentOrderEvent({ message: personal(nullableStr("the service's words: they can say anything about the buyer")) })),
  "fulfillments/create": e("A fulfilment was made. An imported one (imported: true) carries the order's id, number and status and the source's fulfilment id instead.", ["cm.fulfillment.create", "cm.order.import"], {
    ...fulfillment,
    properties: { ...fulfillment.properties, id: { type: ["integer", "string", "null"], description: "the fulfilment's numeric id; an imported row carries its order's id" }, number: int(), fulfillmentSourceId: str(), imported },
    required: ["id", "status"],
  }),
  "fulfillments/update": e("A fulfilment's tracking or status changed, or it was cancelled. `shipmentStatusChanged` names the new shipment status when an event moved it.", ["cm.fulfillment.update", "cm.fulfillment.cancel", "cm.fulfillment_event.create", "cm.fulfillment.sync_tracking", "cm.shipping_label.buy"], fulfillment),
  "fulfillment_events/create": e("A shipment event was recorded for a fulfilment (Shopify's FulfillmentEvent): a status, a time and a place, from a person or a carrier.", ["cm.fulfillment_event.create", "cm.fulfillment.update", "cm.fulfillment.sync_tracking"], obj({
    id: int(), admin_graphql_api_id: str(), fulfillmentEventId: str(), fulfillment_id: { type: ["integer", "null"] }, fulfillmentId: str(), order_id: int(), status: str("a FulfillmentEventStatus, lower case"), message: nullableStr(),
    happened_at: str(), estimated_delivery_at: nullableStr(), address1: nullableStr(), city: nullableStr(), province: nullableStr(), country: nullableStr(), zip: nullableStr(),
    latitude: { type: ["number", "null"] }, longitude: { type: ["number", "null"] }, source: str("manual, or the carrier's key"), created_at: str(), updated_at: str(),
  }, ["id", "fulfillmentId", "order_id", "status", "happened_at"])),
  "discounts/create": e("A discount was created.", ["cm.discount.create"], discount),
  "discounts/update": e("A discount changed.", ["cm.discount.update", "cm.discount.bulk"], discount),
  "discounts/delete": e("A discount was deleted.", ["cm.discount.delete", "cm.discount.bulk"], discount),
  "discounts/redeemcode_added": e("A code was added to a code discount (Shopify's discountRedeemCodeBulkAdd): one event per stored code; a refused code has none.", ["cm.discount.redeem_codes_add"], redeemCode),
  "discounts/redeemcode_removed": e("A code was removed from a code discount: one event per deleted code.", ["cm.discount.redeem_codes_delete"], redeemCode),
  "shipping_zones/create": e("A shipping zone was created.", ["cm.shipping_zone.create", "cm.shipping_profile.configure"], zone()),
  "shipping_zones/update": e("A shipping zone changed.", ["cm.shipping_zone.update"], zone({ active: bool() })),
  "shipping_zones/delete": e("A shipping zone was deleted.", ["cm.shipping_zone.delete"], obj({ id: str(), name: str() })),
  "shipping_rates/create": e("A shipping rate was created.", ["cm.shipping_rate.create", "cm.shipping_profile.configure"], rate()),
  "shipping_rates/update": e("A shipping rate changed.", ["cm.shipping_rate.update"], rate({ active: bool() })),
  "shipping_rates/delete": e("A shipping rate was deleted.", ["cm.shipping_rate.delete"], obj({ id: str(), zoneId: str(), name: str() })),
  "scheduled_prices/create": e("A scheduled price was created.", ["cm.scheduled_price.create"], scheduled),
  "scheduled_prices/update": e("A scheduled price changed.", ["cm.scheduled_price.update"], scheduled),
  "scheduled_prices/delete": e("A scheduled price was deleted.", ["cm.scheduled_price.delete"], scheduled),
  "shop/create": e("A new shop was created.", ["cm.shop.create"], obj({ orgId: str(), handle: str() })),
  "shop/console_bind": e("A Console organization and store were bound to the shop.", ["cm.shop.console_bind"], obj({ orgId: str(), consoleOrgId: str(), consoleStoreId: str() })),
  "shop/console_unbind": e("The shop's Console binding was revoked, with every key the Console exchange minted for it.", ["cm.shop.console_unbind"], obj({ orgId: str(), consoleOrgId: str(), consoleStoreId: str(), revokedKeys: int() })),
  "shop/key_rotate": e("The shop has a new active data encryption key. The payload holds its ids, never the key.", ["cm.shop.key_rotate"], obj({ orgId: str(), keyId: str(), kekId: str() })),
  "shop/keys_destroy": e("The disabled shop's data encryption keys were destroyed and its sealed secrets deleted.", ["cm.shop.keys_destroy"], obj({ orgId: str(), destroyedCount: int() })),
  "shop/domain_remove": e("A custom domain was removed from the shop.", ["cm.shop.domain_remove", "cm.domain.remove"], obj({ host: str() })),
  "shop/domain_set": e("The shop domain binding or verification changed.", ["cm.shop.domain_set", "cm.domain.add", "cm.domain.verify"], obj({ host: str(), verified: bool() })),
  "shop/disable": e("The shop was disabled.", ["cm.shop.disable"], obj({ orgId: str() })),
  "shop/secret_set": e("The named secret was set.", ["cm.shop.secret_set"], obj({ name: str(), set: bool() })),
  "shop/update": e("A shop setting, store detail, tax registration or origin, policy, checkout or customer account setting, checkout theme or blocks, custom pixel, or risk-hold rule changed.", ["cm.shop.settings_update", "cm.shop.details_update", "cm.shop.update", "cm.checkout.settings_update", "cm.privacy.settings_update", "cm.customer_account.settings_update", "cm.checkout.theme_set", "cm.checkout.blocks_set", "cm.web_pixel.configure", "cm.pixel.create", "cm.pixel.update", "cm.pixel.connect", "cm.pixel.disconnect", "cm.pixel.delete", "cm.app.install_source", "cm.app.upgrade_source", "cm.app.uninstall", "cm.tax.set_mode", "cm.tax.add_registration", "cm.tax.expire_registration", "cm.tax.set_origin", "cm.tax.create_override", "cm.tax.update_override", "cm.tax.delete_override", "cm.policy.set", "cm.shop.set_risk_policy"], obj({ name: str(), email: nullableStr(), contactEmail: nullableStr(), ianaTimezone: nullableStr(), address: { type: ["object", "null"] }, unitSystem: str(), weightUnit: str(), currencyFormats: { type: "object" }, orderNumberFormatPrefix: str(), orderNumberFormatSuffix: str(), checkout: { type: "object", description: "the checkout settings after a change to them" }, customerAccounts: { type: "object", description: "the customer account settings after a change to them" }, checkoutTheme: { type: "object", description: "the checkout theme after a change to it" }, customPixel: obj({ id: str(), name: str(), kind: str(), status: str() }), changed: arr(str()), updated: arr(str()), taxMode: str(), previousTaxMode: str(), policy: str(), title: str(), previousVersion: { type: ["integer", "null"] }, deleted: bool(), version: { type: ["integer", "null"] }, holdHighRiskOrders: bool(), previousHoldHighRiskOrders: bool() }, [])),
  "marketing/sms_opt_in": e("A shopper opted in to the selected SMS list after payment.", [], obj({ customer_id: personal(str()), list_key: str(), consented_at: str() })),
  "customer_segments/create": e("A customer segment was created.", ["cm.customer_segment.create"], obj({ id: str(), version: int() })),
  "customer_segments/update": e("A customer segment was updated.", ["cm.customer_segment.update"], obj({ id: str(), version: int() })),
  "customer_segments/delete": e("A customer segment was deleted.", ["cm.customer_segment.delete"], obj({ id: str(), version: int() })),
  "customers/create": e("A customer account was created, by the customer or by an import.", ["cm.customer.create"], customer()),
  "customers/update": e("A customer's profile changed.", ["cm.customer.update", "cm.customer.merge", "cm.customer.tax_exemptions_add", "cm.customer.tax_exemptions_remove", "cm.tags.bulk_update"], customer()),
  "customers/enable": e("A customer's account was enabled (their orders were linked to it).", [], customer({ linked_orders: int() }), "emitted"),
  "customers/contacted": e("Staff emailed a customer a message (the contact_customer notification).", ["cm.customer.contact"], obj({ id: str(), subject: personal(str()), message: personal(str()), sender_name: personal(str()) }, ["id"])),
  "customers/email_changed": e("A customer's email address changed; the new address is told (the customer_email_change_confirmation notification).", ["cm.customer.update"], obj({ id: str() }, ["id"])),
  "customers/marketing_confirmed": e("A customer opted in to email marketing; they are sent the customer_marketing_confirmation notification.", ["cm.customers.record_marketing_consent"], obj({ id: str() }, ["id"])),
  "customer_payment_methods/update_requested": e("Staff asked a customer to update a saved payment method (the customer_payment_method_update_request notification).", ["cm.customer.request_payment_method_update"], obj({ id: str(), payment_method_id: str() }, ["id"])),
  "orders/link_sent": e("Staff sent the buyer their order status link (the order_link notification).", ["cm.order.send_status_link"], obj({ id: str(), order_id: str() }, ["id"])),
  "orders/payment_reminder": e("Staff sent the buyer a payment reminder (the payment_reminder notification).", ["cm.order.send_payment_reminder"], obj({ id: str(), order_id: str(), payment_schedule_id: str() }, ["id"])),
  "gift_cards/receipt": e("A gift card's buyer is sent a receipt naming the recipient (the gift_card_receipt notification).", ["cm.gift_card.issue"], obj({ id: str(), buyer_id: str(), recipient_id: str() }, ["id"])),
  "customers/marketing_consent_update": e("A customer's email marketing consent changed.", ["cm.customers.record_marketing_consent", "cm.customer.create", "cm.customer.update"], customer({ marketing_consent: obj({ channel: str(), state: str(), source: str(), consented_at: str(), opt_in_level: nullableStr() }) })),
  "customers/sms_marketing_consent_update": e("A customer's SMS marketing consent changed.", ["cm.customer.sms_consent_update", "cm.customer.create", "cm.customer.update", "cm.customer.merge"], customer({ marketing_consent: obj({ channel: str(), state: str(), source: str(), consented_at: str(), opt_in_level: nullableStr() }) })),
  "customers/data_request": e("A customer's data was requested (GDPR).", ["cm.customers.data_request"], obj({ customer: customerRef, orders_requested: arr(int()), data_request: obj({ id: str() }) })),
  "customers/merge": e("Two customers were merged. The payload has the ids of the kept and the deleted customer and of the merge job, the status (completed) and an empty errors list, as in Shopify's customers/merge webhook.", ["cm.customer.merge"], obj({ admin_graphql_api_customer_kept_id: str(), admin_graphql_api_customer_deleted_id: str(), admin_graphql_api_job_id: nullableStr(), status: str("completed or failed"), errors: arr(obj({ customer_ids: arr(int()), field: str(), message: str() }, ["field", "message"])) })),
  "store_credit/credit": e("Store credit was added to a customer. Shopify has no webhook for this; the name is Archway's.", ["cm.customer.store_credit_credit"], obj({ customer_id: int(), admin_graphql_api_id: str(), entry_id: str(), currency: str(), amount: str(), balance: str(), expires_at: nullableStr() })),
  "store_credit/debit": e("Store credit was taken from a customer. Shopify has no webhook for this; the name is Archway's.", ["cm.customer.store_credit_debit"], obj({ customer_id: int(), admin_graphql_api_id: str(), entry_id: str(), currency: str(), amount: str(), balance: str(), expires_at: nullableStr() })),
  "customers/comment_added": e("A staff member added a comment to a customer's timeline. The payload holds ids only.", ["cm.customer.comment_add"], obj({ id: int(), admin_graphql_api_id: str(), comment_id: str() })),
  "customers/delete": e("A customer was deleted by a merge. The payload holds the id only.", ["cm.customer.merge"], obj({ id: int(), admin_graphql_api_id: str() })),
  "customers/redact": e("A customer's personal data was erased (GDPR).", ["cm.customers.redact"], obj({ customer: customerRef, orders_to_redact: arr(int()), redact_request: obj({ id: str() }) })),
  "customer_addresses/create": e("An address was added to a customer, by them or by staff.", ["cm.customer.address_create"], address),
  "customer_addresses/update": e("A customer's address changed, or became the default.", ["cm.customer.address_update", "cm.customer.address_set_default"], address),
  "customer_addresses/delete": e("A customer's address was removed.", ["cm.customer.address_delete"], address),
  "customer_invites/create": e("A staff member asked for a customer account invitation to be emailed. The payload holds ids only.", ["cm.customer.send_invite"], obj({ invite_id: str(), customer_id: int(), admin_graphql_api_id: str() })),
  "customer_sessions/create": e("A customer signed in to a storefront.", [], obj({ customer_id: int(), admin_graphql_api_id: str(), client_id: str(), session_id: str() })),
  "customer_sessions/delete": e("A customer signed out.", [], obj({ client_id: str(), session_id: str() })),
  "customer_account_clients/create": e("A storefront's OAuth client was registered. The payload never holds the secret.", ["cm.customer_account.register_client"], obj({ client_id: str(), redirect_uris: arr(str()), public: bool() })),
  "ucp_platforms/create": e("An agent platform was approved to sign UCP requests. The payload never holds a key.", ["cm.ucp_platform.register"], obj({ id: str(), name: str(), profile_url: str(), key_ids: arr(str()) })),
  "ucp_platforms/revoke": e("An agent platform was revoked.", ["cm.ucp_platform.revoke"], obj({ id: str(), name: str(), profile_url: str() })),
  "customer_account_clients/update": e("A storefront's OAuth client changed its redirect addresses.", ["cm.customer_account.update_client"], obj({ client_id: str(), redirect_uris: arr(str()) })),
  // Finance. Shopify has no payout webhook topic: these are Archway's.
  "payouts/create": e("A payout of the shop's Stripe balance was first seen, by its `payout.*` webhook or by the finance sync (whichever came first).", [], payout),
  "payouts/update": e("A payout's status, arrival date or amount changed. A late event of an earlier status changes nothing.", [], payout),
  "keys/scope_grant": e("A key was granted a scope (customer_pii to an agent key; finance to an agent key or a staff person's key).", ["cm.key.scope_grant"], obj({ key_id: str(), scope: str(), scopes: arr(str()), display: personal(str("the key's name, as the owner typed it")) })),
  // Apps. app/uninstalled and app/scopes_update are Shopify's topics and reach only the app they are about; the rest are Archway's own.
  "app/create": e("An app was made. The payload never holds the client secret.", ["cm.app.create", "cm.app.install_source", "cm.platform_app.install"], appShape),
  "app/update": e("An app's name, address, redirect URLs or requested scopes changed.", ["cm.app.update", "cm.app.upgrade_source"], appShape),
  "app/install": e("An app was installed (its first grant of scopes).", ["cm.app.install", "cm.app.install_source", "cm.app.upgrade_source", "cm.platform_app.install"], obj({ ...appFields, installation_id: str(), scopes: arr(str()) })),
  "app/scopes_update": e("An installed app's granted scopes changed. Sent to that app only (Shopify's APP_SCOPES_UPDATE).", ["cm.app.install", "cm.app.upgrade_source", "cm.platform_app.install"], obj({ id: str("gid://shopify/AppInstallation/…"), previous: arr(str()), current: arr(str()), updated_at: str() })),
  "app/rotate_secret": e("An app's client secret was replaced. The payload never holds a secret.", ["cm.app.rotate_secret"], appShape),
  "bulk_operations/finish": e("A bulk query or mutation ended: completed, failed or canceled (Shopify's BULK_OPERATIONS_FINISH). Sent to the app that ran it; an operation a staff or agent key ran goes to the shop's subscriptions. Read the result through bulkOperation(id) or node(id).",
    ["cm.bulk_operation.run_query", "cm.bulk_operation.run_mutation", "cm.bulk_operation.cancel"],
    obj({ admin_graphql_api_id: str("gid://shopify/BulkOperation/…"), completed_at: nullableStr(), created_at: str(), error_code: nullableStr("ACCESS_DENIED, INTERNAL_SERVER_ERROR or TIMEOUT"), status: str("completed, failed or canceled"), type: str("query or mutation") },
      ["admin_graphql_api_id", "completed_at", "created_at", "error_code", "status", "type"])),
  "app/uninstalled": e("An app was uninstalled. Sent to that app only, signed with its client secret; the payload is the shop (Shopify's APP_UNINSTALLED).", ["cm.app.uninstall", "cm.platform_app.uninstall"], shopShape),
  "shop/redact": e("Shopify's mandatory compliance webhook: 48 hours after an app is uninstalled it is told to erase what it holds about the shop. Sent to that app only, at the address in its configuration (complianceUrls).", ["cm.app.uninstall", "cm.platform_app.uninstall"], shopShape),
  "webhook_subscriptions/create": e("An app subscribed to a topic.", ["cm.webhook.subscribe", "cm.app.install_source", "cm.app.upgrade_source"], subscription),
  "webhook_subscriptions/delete": e("An app's subscription was removed.", ["cm.webhook.unsubscribe", "cm.app.upgrade_source", "cm.app.uninstall"], subscription),
  // Orders and fulfilment (lane O).
  "orders/status_links_revoked": e("Every order-status link already sent for an order was ended.", ["cm.order.revoke_status_links"], obj({ id: int(), number: int() })),
  "orders/updated": e("An order's payment terms, tags or note changed, it was closed (closed_at set) or reopened (closed_at null), it was cancelled (sent beside orders/cancelled, as Shopify sends it), an edit changed what it costs, a payment for that edit was collected, or its review flag changed.", ["cm.order.payment_terms", "cm.order.update", "cm.order.close", "cm.order.open", "cm.order.cancel", "cm.orders.void", "cm.order.bulk_status", "cm.tags.bulk_update", "cm.order_edit.commit", "cm.order_edit.mark_paid"], order({
    payment_terms_id: nullableStr("sent when manual terms change, null when removed"),
    closed_at: nullableStr("sent when the order was closed or reopened"),
    current_total_price_minor: str("sent by an edit's commit: the order's total after it, in minor units"),
    current_total_shipping_minor: str("sent by an edit's commit: the order's shipping total after it, in minor units"),
    current_total_tax_minor: str("sent by an edit's commit: the order's tax after it, in minor units"), edited_at: str("sent by an edit's commit"),
    payment_collected_minor: str("sent when a payment for an edit was collected"), order_edit_id: str("sent with payment_collected_minor: the edit it paid"),
    overpaid_minor: str("sent with payment_collected_minor when more was paid than the edit asked"),
    attention_reason: nullableStr("sent when the order's review flag changed (a tax review cleared, a tax split flagged): its segments joined by \"; \", null when none is left"),
  })),
  "orders/edited": e("An order was edited or the shop requested payment for an edit.", ["cm.order.edit", "cm.order_edit.commit", "cm.order_edit.send_payment_link"], obj({ order: order(), order_edit: obj({
    id: str(), order_id: int(), admin_graphql_api_id: str("gid://shopify/OrderEdit/…"), created_at: str(),
    staff_note: personal(nullableStr("what staff wrote on the edit")), edited_by: personal(str("who made the edit")),
    notify_customer: bool("sent by a commit"),
    payment_link: bool("The shop requested payment for the edit"),
    expires_at: int("Payment link expiry in Unix seconds"),
    session_digest: str("Identifies the requested payment session without exposing its link"),
    line_items: obj({ additions: arr(editLine), removals: arr(editLine) }),
    shipping_lines: arr(obj({ op: str(), shippingLineId: str(), title: str(), fromPriceMinor: nullableStr(), toPriceMinor: nullableStr() })),
    shipping_difference_minor: str("what the edit changed the order's shipping by, in minor units"),
    price_difference_minor: str("what the edit changed the order's price by, in minor units"),
    tax_difference_minor: str("what the edit changed the order's tax by, in minor units"),
    balance_minor: str("What the customer owes after the edit, in minor units"),
    total_minor: str("sent by a commit: the order's total after it, in minor units"),
  }, ["id"]) })),
  "orders/risk_assessment_changed": e("An order's fraud risk assessment has a new level or new facts (Shopify's OrderRiskAssessment). `held` says this assessment put the order on hold.", ["cm.order.assess_risk"], obj({
    order_id: int(), admin_graphql_api_order_id: str(), risk_level: str("low, medium or high (Shopify's webhook spelling)"), previous_risk_level: nullableStr(), provider_title: str(), held: bool(), created_at: str(),
    facts: arr(obj({ sentiment: str("NEGATIVE, NEUTRAL or POSITIVE"), description: personal(str("names the billing and shipping countries")) })),
  }, ["admin_graphql_api_order_id", "risk_level", "facts"])),
  "orders/cancelled": e("An order was cancelled. An imported one (imported: true) carries only its id and number.", ["cm.order.cancel", "cm.orders.void", "cm.order.import"], {
    ...order({ restock: bool(), cancelled_by: str() }),
    properties: { ...order().properties, id: { type: ["integer", "string"] }, number: int(), restock: bool(), cancelled_by: str(), notify_customer: bool(), async_payment_failed: bool("An asynchronous checkout payment failed"), imported },
    required: ["id"],
  }),
  "orders/fulfilled": e("Every line of an order is fulfilled.", ["cm.fulfillment.create", "cm.fulfillment.cancel"], order()),
  "orders/partially_fulfilled": e("Some of an order's lines are fulfilled.", ["cm.fulfillment.create", "cm.fulfillment.cancel"], order()),
  "draft_orders/create": e("A draft order was created.", ["cm.draft_order.create"], draftOrder),
  "draft_orders/update": e("A draft order changed or was completed.", ["cm.draft_order.update", "cm.draft_order.bulk", "cm.draft_order.complete", "cm.tags.bulk_update"], draftOrder),
  "draft_orders/delete": e("A draft order was deleted.", ["cm.draft_order.delete", "cm.draft_order.bulk"], draftOrder),
  // Gift cards, returns and abandoned checkouts (lane R).
  "gift_cards/create": e("A gift card was issued or imported.", ["cm.gift_card.issue", "cm.gift_card.import"], giftCard),
  // A late high-risk Stripe charge that holds a paid order disables the cards it issued (gift_cards/disable): a webhook, so no governed action
  // (src/giftcards/products.ts voidCardsForHold). Releasing the hold enables them again when the order has no refund (gift_cards/update).
  "gift_cards/update": e("A gift card was updated or its code reissued.", ["cm.gift_card.update", "cm.gift_card.import", "cm.giftcard.reissue_code", "cm.order.release_hold"], giftCard),
  "gift_cards/disable": e("A gift card was disabled: by staff, by an import, or by a refund of the unused card it was bought as (src/giftcards/refunded-products.ts). An Archway topic: it is absent from Shopify's published WebhookSubscriptionTopic list (VFREF L2).", ["cm.gift_card.disable", "cm.gift_card.import", "cm.payment.refund"], giftCard),
  "shipping_labels/return_purchased": e("A prepaid return label is ready.", ["cm.shipping_label.buy"], obj({
    id: str("The shipping label's UUID"),
  })),
  "shipping_labels/carrier_adjustment": e("A carrier reweighed or re-rated a bought label and charged or credited the difference (db/0896): one event per adjustment, never repeated for the same carrier reference. Amounts are decimal text in `currency`; a credit is negative.", ["cm.shipping_label.record_adjustment"], obj({
    id: str("The ledger entry's UUID"), label_id: str("The shipping label's UUID"), order_id: str(), fulfillment_id: nullableStr(), currency: str(),
    carrier_cost: str("the carrier's charge (negative: a credit)"), platform_fee: str("the platform's markup on it, when the platform pays the carrier"), billed: str("what the merchant is billed"),
    billing_mode: str("byok, merchant_wallet or platform_consolidated"), provider_reference: nullableStr("the carrier's id for the adjustment"),
    reason: personal(nullableStr("the carrier's or the person's words for the adjustment")), declared_weight_grams: { type: ["integer", "null"] }, actual_weight_grams: { type: ["integer", "null"] },
  }, ["id", "label_id", "order_id", "currency", "carrier_cost", "platform_fee", "billed", "billing_mode"])),
  "reverse_deliveries/attach_deliverable": e("Shipping information was attached to a reverse delivery.", ["cm.return.delivery_create", "cm.return.delivery_update"], obj({
    id: int(), admin_graphql_api_id: str(), return: obj({ id: int(), admin_graphql_api_id: str() }),
    order_id: str(), return_id: str(), delivery_id: str(), delivery_version: int(), notify_customer: bool(),
    shipping_deliverable: obj({
      tracking: { ...obj({ carrier_name: nullableStr(), tracking_number: personal(nullableStr()), tracking_url: personal(nullableStr()) }), type: ["object", "null"] },
      label: { ...obj({ public_file_url: personal(str()), created_at: str() }), type: ["object", "null"] },
    }),
  })),
  "reverse_fulfillment_orders/dispose": e("Returned goods received a disposition at the warehouse.", ["cm.return.dispose", "cm.return.process", "cm.return.restock", "cm.payment.refund"], obj({
    id: int(), admin_graphql_api_id: str(), dispositions: arr(obj({
      reverse_fulfillment_order_line_item_id: str(), reverse_delivery_line_item_id: nullableStr(), location_id: nullableStr(), quantity: { type: "integer", minimum: 1 },
      type: { type: "string", enum: ["restocked", "not_restocked", "missing", "processing_required"] },
    }, ["reverse_fulfillment_order_line_item_id", "location_id", "quantity", "type"])),
  })),
  "returns/request": e("A return was requested.", ["cm.return.request", "cm.return.create"], returnShape),
  "returns/approve": e("A return was approved.", ["cm.return.approve", "cm.return.create"], returnShape),
  "returns/decline": e("A return was declined.", ["cm.return.decline"], returnShape),
  "returns/receive": e("Returned goods arrived.", ["cm.return.receive", "cm.return.process", "cm.payment.refund"], returnShape),
  "returns/restock": e("Returned goods were put back on hand.", ["cm.return.restock", "cm.return.dispose", "cm.return.process", "cm.payment.refund"], returnShape),
  "returns/cancel": e("An unprocessed return was canceled.", ["cm.return.cancel"], returnShape),
  "returns/update": e("Unprocessed units were removed from a return.", ["cm.return.remove"], obj({
    id: int(), admin_graphql_api_id: str(), order_id: int(),
    return_line_items: obj({ removals: arr(obj({ admin_graphql_api_id: str(), delta: { type: "integer", minimum: 1 } })) }),
    restocking_fees: feeChanges, return_shipping_fees: feeChanges,
  })),
  "returns/close": e("A return was closed.", ["cm.return.close", "cm.return.remove"], returnShape),
  "returns/reopen": e("A closed return was reopened.", ["cm.return.reopen"], returnShape),
  "returns/process": e("Return lines were processed or an exchange balance was settled.", ["cm.return.process", "cm.return.settle_exchange", "cm.payment.refund"], returnShape),
  "checkouts/payment_failed": e("A payment attempt on a checkout failed (a declined card, a failed bank debit). The checkout stays open and held unless `terminal`: Stripe cancelled the payment intent, and the checkout was released (`released`). Queued once per Stripe event.", [], obj({
    checkoutId: str(), orderId: nullableStr("the order the checkout already made, when it has one"), orderNumber: { type: ["integer", "null"] }, paymentIntent: str(), attempt: int("how many failed attempts the checkout has, this one included"),
    errorCode: nullableStr(), declineCode: nullableStr(), message: personal(nullableStr()), amountMinor: str("minor units, as a string"), currency: str(), terminal: bool(), released: bool(), occurredAt: str(),
  }, ["checkoutId", "paymentIntent", "attempt", "amountMinor", "currency", "terminal", "released", "occurredAt"])),
  "checkouts/abandoned": e("A shopper left a checkout unpaid; the reminder email reads this row. The cron route queues it.", [], obj({ cartId: str(), checkoutId: str(), lastActivityAt: str() })),
  // Markets.
  "markets/create": e("A market was created.", ["cm.market.create"], market),
  "markets/update": e("A market, its countries, catalog or fixed prices changed.", ["cm.market.update", "cm.market.set_prices", "cm.market.remove_prices", "cm.market.set_catalog"], market),
  "markets/delete": e("A market was deleted.", ["cm.market.delete"], market),
  "markets_backup_region/update": e("The shop's backup region changed.", ["cm.market.backup_region_update", "cm.market.create", "cm.market.update", "cm.market.delete"], obj({
    admin_graphql_api_id: str("gid://shopify/MarketRegion/…"), code: str("Two-letter country code"),
  })),
  "exchange_rates/update": e("An exchange rate was stored, by hand or by the refresh.", ["cm.exchange_rate.set", "cm.exchange_rate.refresh", "cm.market.create", "cm.market.update"], exchangeRate),
  // Shopify importer (lane I).
  "imports/create": e("An import run was recorded.", ["cm.import.record_run"], obj({
    id: str(), source: str(), format: str(), counts: { type: "object", description: "per record type, how many were created, updated, unchanged or refused", additionalProperties: { type: "object", additionalProperties: int() } },
  })),
  "imports/queue": e("A Shopify import was queued.", ["cm.import.start"], importJob),
  "imports/start": e("A Shopify import started.", ["cm.import.start"], importJob),
  "imports/progress": e("A Shopify import reached a progress checkpoint.", ["cm.import.start"], importJob),
  "imports/complete": e("A Shopify import completed.", ["cm.import.start"], importJob),
  "imports/fail": e("A Shopify import stopped before completion.", ["cm.import.start"], importJob),
  // Bundles and inventory operations (lane B).
  "bundles/create": e("A fixed bundle was created.", ["cm.bundle.create"], bundle),
  "bundles/update": e("A bundle's components or price changed.", ["cm.bundle.update"], bundle),
  "bundles/delete": e("A bundle was deleted.", ["cm.bundle.delete"], bundle),
  "inventory_levels/update": e("Stock at a location changed (one row per level, its final state).", ["cm.inventory.activate", "cm.inventory.transfer_ready", "cm.inventory.toggle_activation", "cm.inventory.adjust", "cm.inventory.move", "cm.location.deactivate", "cm.inventory.receive_incoming", "cm.inventory.transfer_ship", "cm.inventory.transfer_receive", "cm.inventory.transfer_cancel", "cm.inventory_shipment.ship", "cm.inventory_shipment.create_in_transit", "cm.inventory_shipment.receive", "cm.purchase_order.order", "cm.purchase_order.receive", "cm.purchase_order.close"], inventoryLevel),
  "variants/in_stock": e(
    "A product variant came back into stock (online sellable inventory crossed from zero or below to above zero).",
    ["cm.inventory.activate", "cm.inventory.adjust", "cm.inventory.move", "cm.inventory.receive_incoming", "cm.inventory.set", "cm.inventory.transfer_receive", "cm.inventory.transfer_cancel", "cm.inventory_shipment.receive", "cm.purchase_order.receive", "cm.location.deactivate", "cm.order.cancel", "cm.orders.void", "cm.order.edit", "cm.order_edit.commit", "cm.return.restock", "cm.return.dispose", "cm.return.process", "cm.payment.refund"],
    obj({
      id: int("the variant's numeric id"),
      product_id: int("the parent product's numeric id"),
      admin_graphql_api_id: str("gid://shopify/ProductVariant/…"),
      variant_id: str("the variant's uuid"),
      inventory_quantity: int("the variant's online sellable quantity after restock"),
      old_inventory_quantity: int("the variant's online sellable quantity before restock (zero or below)"),
    }),
  ),
  "taxonomy_categories/create": e("A product category was imported.", ["cm.import.upsert_record"], obj({ id: str(), name: str(), parentId: nullableStr() })),
  "back_in_stock/notify": e("A shopper on a variant's back-in-stock waitlist is to be told it is available again; the restock email reads this row. Queued by the stock change that restocked it, one row per shopper; no webhook carries it.", [], obj({ subscription_id: str(), variant_id: str() })),
  "inventory_levels/low_stock": e("Available stock fell to or under the level's low-stock threshold. A database trigger queues it, so every path that moves stock is covered.", [], obj({
    admin_graphql_api_id: str(), inventory_item_id: str(), variant_id: int(), location_id: str(), sku: nullableStr(), available: int(), threshold: int(),
  })),
  "inventory_shipments/create": e("A shipment of part of a transfer was created.", ["cm.inventory_shipment.create", "cm.inventory_shipment.create_in_transit"], shipment),
  "inventory_shipments/delete": e("A draft shipment was deleted.", ["cm.inventory_shipment.delete"], shipment),
  "inventory_shipments/update": e("A shipment changed or shipped.", ["cm.inventory_shipment.update", "cm.inventory_shipment.ship", "cm.inventory_shipment.create_in_transit"], shipment),
  "inventory_shipments/receive": e("A shipment's lines were received.", ["cm.inventory_shipment.receive"], shipment),
  "inventory_transfers/create": e("A stock transfer was created.", ["cm.inventory.transfer_create", "cm.inventory.transfer_ready"], transfer),
  "inventory_transfers/update": e("A draft transfer changed.", ["cm.inventory.transfer_update", "cm.inventory.transfer_ready"], transfer),
  "inventory_transfers/ship": e("A transfer shipped.", ["cm.inventory.transfer_ship", "cm.inventory_shipment.ship", "cm.inventory_shipment.create_in_transit"], transfer),
  "inventory_transfers/receive": e("A transfer's lines were received.", ["cm.inventory.transfer_receive", "cm.inventory_shipment.receive"], transfer),
  "inventory_transfers/cancel": e("A transfer was cancelled.", ["cm.inventory.transfer_cancel"], transfer),
  "inventory_transfers/delete": e("A draft transfer was deleted.", ["cm.inventory.transfer_delete"], transfer),
  "purchase_orders/create": e("A purchase order was created as a draft.", ["cm.purchase_order.create"], purchaseOrder),
  "purchase_orders/update": e("A draft purchase order changed.", ["cm.purchase_order.update"], purchaseOrder),
  "purchase_orders/order": e("A purchase order was ordered: its quantities are incoming at the destination.", ["cm.purchase_order.order"], purchaseOrder),
  "purchase_orders/receive": e("Lines of a purchase order were received.", ["cm.purchase_order.receive"], purchaseOrder),
  "purchase_orders/close": e("A purchase order was closed.", ["cm.purchase_order.close"], purchaseOrder),
  "purchase_orders/delete": e("A draft purchase order was deleted.", ["cm.purchase_order.delete"], purchaseOrder),
  // Subscriptions (lane S).
  "selling_plan_groups/create": e("A selling plan group was created.", ["cm.selling_plan_group.create"], sellingPlanGroup),
  "selling_plan_groups/update": e("A selling plan group changed.", ["cm.selling_plan_group.update", "cm.selling_plan_group.set_membership"], sellingPlanGroup),
  "selling_plan_groups/delete": e("A selling plan group was deleted.", ["cm.selling_plan_group.delete"], sellingPlanGroup),
  "subscription_contracts/create": e("A subscription contract started (from a paid subscription checkout, or made through the Admin API on a customer's saved card).", ["cm.subscription.draft_commit", "cm.subscription.atomic_create"], contract),
  "subscription_contracts/cancel": e("A subscription contract was cancelled (by staff, by the customer, with its order, or at Stripe). `subscription_contracts/update` is queued too.", ["cm.subscription.cancel", "cm.order.cancel"], contract),
  "subscription_contracts/pause": e("A subscription contract was paused (Shopify's SUBSCRIPTION_CONTRACTS_PAUSE). `subscription_contracts/update` is queued too.", ["cm.subscription.pause"], contract),
  "subscription_contracts/activate": e("A paused or failed subscription contract became active again (Shopify's SUBSCRIPTION_CONTRACTS_ACTIVATE). `subscription_contracts/update` is queued too.", ["cm.subscription.resume"], contract),
  "subscription_contracts/expire": e("A subscription contract expired.", [], contract),
  "subscription_billing_cycles/skip": e("A billing cycle was skipped.", ["cm.subscription.skip"], billingCycle),
  "subscription_billing_cycles/unskip": e("A skipped billing cycle was restored.", ["cm.subscription.unskip"], billingCycle),
  "subscription_contracts/fail": e("A subscription contract was marked failed or its payment could not be collected (Shopify's SUBSCRIPTION_CONTRACTS_FAIL). `subscription_contracts/update` is queued too.", ["cm.subscription.fail"], contract),
  "subscription_contracts/update": e("A subscription contract was cancelled, paused, resumed or skipped, a draft of it was committed, its next billing date was set, a skipped cycle was given back, or its billing state or delivery method changed.", ["cm.subscription.fail", "cm.subscription.select_delivery", "cm.subscription.cancel", "cm.subscription.pause", "cm.subscription.resume", "cm.subscription.skip", "cm.subscription.draft_commit", "cm.subscription.set_next_billing_date", "cm.subscription.unskip"], contract),
  "subscription_billing_attempts/success": e("A renewal was paid and its order made.", [], billingAttempt),
  "subscription_billing_attempts/failure": e("A renewal's payment failed.", [], billingAttempt),
  "subscription_billing_attempts/challenged": e("A renewal's payment needs the customer to authenticate it (3-D Secure).", [], billingAttempt),
  "customer_payment_methods/create": e("A verified card was saved for a customer.", [], paymentMethod),
  "customer_payment_methods/update": e("A saved card was updated.", [], paymentMethod),
  "customer_payment_methods/revoke": e("A saved card was revoked.", [], paymentMethod),
  // Functions.
  "validations/update": e("Archway-specific (no Shopify topic): this installation's cart and checkout validation changed.",
    ["cm.validation.create", "cm.validation.update", "cm.validation.delete", "cm.app.install", "cm.app.upgrade_source", "cm.app.uninstall"],
    obj({ id: str(), function_id: str(), enabled: bool(), block_on_failure: bool(), version: int(), operation: str("create, update or delete") },
      ["id", "function_id", "enabled", "block_on_failure", "version", "operation"])),
  "payment_customizations/update": e("Archway-specific (no Shopify topic): a payment customization registration changed.",
    ["cm.payment_customization.create", "cm.payment_customization.update", "cm.payment_customization.delete", "cm.payment_customization.activate",
      "cm.app.install", "cm.app.upgrade_source", "cm.app.uninstall"],
    obj({ id: str(), function_id: str(), enabled: bool(), version: int(), operation: str("create, update, activate or delete") },
      ["id", "function_id", "enabled", "version", "operation"])),
  "delivery_customizations/update": e("Archway-specific (no Shopify topic): a delivery customization registration changed.",
    ["cm.delivery_customization.create", "cm.delivery_customization.update", "cm.delivery_customization.delete", "cm.delivery_customization.activate",
      "cm.app.install", "cm.app.upgrade_source", "cm.app.uninstall"],
    obj({ id: str(), function_id: str(), enabled: bool(), version: int(), operation: str("create, update, activate or delete") },
      ["id", "function_id", "enabled", "version", "operation"])),
  "functions/update": e("Archway-specific (no Shopify topic): a Wasm function module was installed, enabled or disabled; it is named by its UUID, not a discount id.", ["cm.function.install", "cm.function.enable", "cm.function.disable", "cm.cart_transform.create", "cm.cart_transform.delete", "cm.app.install", "cm.app.install_source", "cm.app.upgrade_source", "cm.app.uninstall"], shopFunction),
  // Notification templates.
  "notifications/update": e("A shop customized a notification template or changed its enabled state.", ["cm.notification.update"], obj({
    handle: str(), version: int(), enabled: bool(), customized: bool(), updated_at: str(),
  })),
  "notifications/revert": e("A shop reverted a notification template back to its default.", ["cm.notification.revert"], obj({
    handle: str(), version: int(), enabled: bool(), updated_at: str(),
  })),
} satisfies Record<string, TopicDef>;

for (const topic of Object.keys(moduleTopics)) {
  if (Object.hasOwn(coreCatalogue, topic)) throw new Error(`Module topic already registered: ${topic}`);
}
// Shopify reserves CUSTOMERS_MARKETING_CONSENT_UPDATE for SMS. Use the same
// mapping for subscription input, GraphQL output and delivery headers.
export const CARRIED_BY: Readonly<Record<string, Topic>> = {
  CUSTOMERS_EMAIL_MARKETING_CONSENT_UPDATE: "customers/marketing_consent_update",
  CUSTOMERS_MARKETING_CONSENT_UPDATE: "customers/sms_marketing_consent_update",
};
const enumByTopic = new Map<string, string>(Object.entries(CARRIED_BY).map(([name, topic]) => [topic, name]));
export const topicEnum = (topic: string) => enumByTopic.get(topic) ?? topic.toUpperCase().replace("/", "_");
/** Two topics with one enum spelling would shadow each other in `topicFrom`: a module's `inventory/levels_update` against Shopify's `inventory_levels/update`. */
export function assertDistinctEnums(topics: string[]) {
  const seen = new Map<string, string>();
  for (const topic of topics) {
    const spelling = topicEnum(topic);
    const other = seen.get(spelling);
    if (other !== undefined && other !== topic) throw new Error(`Topics ${other} and ${topic} share the enum ${spelling}`);
    seen.set(spelling, topic);
  }
}
assertDistinctEnums([...Object.keys(coreCatalogue), ...Object.keys(moduleTopics)]);
export type Topic = keyof typeof coreCatalogue | keyof typeof moduleTopics;
export const EVENT_CATALOGUE: typeof coreCatalogue & Record<Topic, TopicDef> = { ...coreCatalogue, ...moduleTopics };
export const TOPICS = Object.keys(EVENT_CATALOGUE) as Topic[];
export const isTopic = (value: string): value is Topic => Object.hasOwn(EVENT_CATALOGUE, value);

const BY_ENUM = new Map(TOPICS.map((t) => [topicEnum(t), t]));
/** A topic from either spelling (`products/create` or `PRODUCTS_CREATE`), or undefined. */
export const topicFrom = (value: unknown): Topic | undefined => (typeof value === "string" ? (isTopic(value.toLowerCase()) ? (value.toLowerCase() as Topic) : BY_ENUM.get(value.toUpperCase())) : undefined);

/** The catalogue as the API serves it. */
export const catalogueView = () => ({
  version: "2026-10",
  topics: TOPICS.map((topic) => ({ topic, enum: topicEnum(topic), ...EVENT_CATALOGUE[topic] })),
});
