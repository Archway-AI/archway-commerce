// POST /webhooks/shipping/:provider/:orgId: a shipping provider's push for one shop, verified with that shop's sealed secret.
//
//   shipengine, easypost  carrier tracking (src/fulfillment/adapters/*-tracking.ts): matched to a fulfilment by tracking number and carrier.
//   shipbob               a 3PL's shipment updates: an HMAC of the raw body (shipbob-signature, or Standard Webhooks) with shipping.shipbobWebhookSecret;
//                         matched to the ShipBob fulfilment by reference_id (the fulfilment's id) or ShipBob's order id (provider_ref).
//   shipstation           SHIP_NOTIFY: ShipStation v1 signs nothing, so a delivery is ours by the `?token=` on its callback URL
//                         (shipping.shipstationWebhookToken) or, from a signing relay, an HMAC of the raw body in x-archway-shipping-signature
//                         (shipping.shipstationWebhookSecret). Its body only names a resource_url, fetched from ShipStation's own origin with the
//                         shop's API key; the shipments it lists are matched by orderKey (the fulfilment's id), ShipStation's order id or tracking number.
// POST /webhooks/shipping/platform/:provider: the same for Archway Shipping's managed accounts, verified with the platform's secret. The account the
// event names finds the shop.
//
// Every read and write is bound to the addressed shop (withOrg, withTx { orgId }). A delivery that names nothing of the shop's, or that was recorded
// before, answers 200 so the provider does not retry it for ever; a delivery that does not verify answers 401.
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { UserError, WriteError } from "../admin/input.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { shippingAccountOrg } from "../db/preorg.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { deliverWebhooksInBackground, type EventsConfig } from "../events/webhooks.ts";
import { parseEasyPostAccountEvent, parseEasyPostAdjustment, parseEasyPostWebhook, verifyEasyPostWebhook } from "../fulfillment/adapters/easypost-tracking.ts";
import { parseShipBobWebhook, verifyShipBobWebhook } from "../fulfillment/adapters/shipbob.ts";
import { parseShipEngineWebhook, verifyShipEngineWebhook } from "../fulfillment/adapters/shipengine-tracking.ts";
import { fetchShipStationShipNotify, parseShipStationWebhook, verifyShipStationWebhook, verifyShipStationWebhookToken } from "../fulfillment/adapters/shipstation.ts";
import { carrierByCompany, detectCarrier, normalizeNumber } from "../fulfillment/carriers.ts";
import { MAX_EVENT_SKEW_MS, recordShipmentEvent } from "../fulfillment/events.ts";
import type { EventInput } from "../fulfillment/events.ts";
import { recordManagedRefund } from "../fulfillment/labels.ts";
import { MANAGED, recordCarrierAdjustment } from "../fulfillment/label-ledger.ts";
import { shippingLabels } from "../db/schema.ts";
import { CurrencyError } from "../money/currencies.ts";
import { toMinor } from "../money/money.ts";
import { FulfillmentPortError } from "../fulfillment/port.ts";
import type { Tracking } from "../fulfillment/port.ts";
import { lockFulfillment, providerTracking, updateFulfillment } from "../fulfillment/service.ts";
import { readBoundedBytes } from "../http/body.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { logger, setOrgId } from "../ops/log.ts";
import { resolveShippingWebhookShop } from "../shop/resolve.ts";
import { loadShopSettings, shopSettings, type ShopSettings } from "../shop/settings.ts";
import { deliverInBackground, type OutboxConfig } from "./outbox.ts";

const trackers = {
  shipengine: { secret: "shipengineWebhookSecret", verify: verifyShipEngineWebhook, parse: parseShipEngineWebhook },
  easypost: { secret: "easypostWebhookSecret", verify: verifyEasyPostWebhook, parse: parseEasyPostWebhook },
} as const;
export const SHIPPING_WEBHOOK_PROVIDERS = ["shipengine", "easypost", "shipbob", "shipstation"] as const;
type Provider = (typeof SHIPPING_WEBHOOK_PROVIDERS)[number];
const isProvider = (value: string): value is Provider => (SHIPPING_WEBHOOK_PROVIDERS as readonly string[]).includes(value);

/** Test seams only: a local server standing in for ShipStation's API. A shop's settings never name an origin. */
export type ShippingWebhookOptions = { shipstationOrigin?: string; fetch?: typeof fetch; env?: NodeJS.ProcessEnv };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ignored = { ok: true, ignored: true, recorded: 0 };
const headersOf = (c: Context): Record<string, string> => Object.fromEntries(c.req.raw.headers);

type Shipped = { trackingNumber: string | null; events: (EventInput & { externalId: string })[] };
type Candidate = { id: string };

export function shippingWebhookRoutes(db: Db, email?: EmailDeps, outbox?: () => OutboxConfig | undefined, events?: EventsConfig, options: () => ShippingWebhookOptions | undefined = () => undefined): Hono {
  const app = new Hono();

  /** After a commit that recorded something: the outbox, the Shopify-style webhooks and the shipment emails it queued. */
  const sendQueued = (orgId: string) => {
    const config = outbox?.();
    if (config) deliverInBackground(db, config, orgId);
    if (events) deliverWebhooksInBackground(db, events, orgId);
    if (email) void deliverEmailsInBackground(db, email, orgId);
  };

  /**
   * One 3PL shipment: the tracking it newly reports goes onto the fulfilment, then each event is recorded (src/fulfillment/events.ts dedupes on the
   * provider's id, and an out-for-delivery or delivered status mails the customer). The fulfilment is read under its lock inside the transaction, so
   * a person's edit made since the candidates were read never turns a verified delivery away: the update goes on the version the lock read. Null
   * only when the fulfilment is no longer shipping (cancelled meanwhile, a 409): nothing to retry.
   */
  const apply = (orgId: string, provider: "shipbob" | "shipstation", target: Candidate, reported: Tracking, shipped: Shipped, now: Date) =>
    withTx(db, async (tx: Tx) => {
      let recorded = 0;
      let trackingUpdated = false;
      const { fulfillment: current } = await lockFulfillment(tx, orgId, target.id, null);
      const tracking = providerTracking(reported);
      const number = tracking.number && normalizeNumber(tracking.number);
      if (number && normalizeNumber(current.trackingNumber ?? "") !== number) {
        // The fulfilment keeps whether its customer is mailed: a provider's tracking never turns the shipment emails off.
        await updateFulfillment(tx, orgId, current.id, current.version, {
          trackingCompany: tracking.company, trackingNumber: tracking.number, trackingUrl: tracking.url, notifyCustomer: current.notifyCustomer,
        }, now);
        trackingUpdated = true;
      }
      for (const event of shipped.events) {
        if (event.happenedAt && event.happenedAt.getTime() > now.getTime() + MAX_EVENT_SKEW_MS) continue;
        const result = await recordShipmentEvent(tx, orgId, target.id, event, provider, event.externalId, now);
        if (result.event) recorded++;
      }
      return { recorded, trackingUpdated };
    }, { orgId }).catch(error => {
      // The fulfilment was cancelled (or changed) between the candidate read and its lock: lockFulfillment and updateFulfillment refuse with a 409,
      // as a UserError or a WriteError. The delivery is acknowledged and nothing is recorded.
      if ((error instanceof UserError || error instanceof WriteError) && error.status === 409) return null;
      throw error;
    });

  /** The shop's active fulfilments through `provider` that one of the keys names. More than one distinct fulfilment is ambiguous. */
  const candidates = async (orgId: string, provider: string, keys: { id?: string | null; providerRef?: string | null; trackingNumber?: string | null }) => {
    const id = keys.id && UUID.test(keys.id) ? keys.id.toLowerCase() : null;
    const ref = keys.providerRef ?? null;
    const number = keys.trackingNumber ? normalizeNumber(keys.trackingNumber) : null;
    if (!id && !ref && !number) return [];
    const { rows } = await db.execute<Candidate>(sql`select id from base.cm__fulfillments
      where org_id = ${orgId} and provider = ${provider} and status in ('pending','open','success')
        and (id = ${id}::uuid or provider_ref = ${ref} or upper(regexp_replace(tracking_number, '[[:space:]-]+', '', 'g')) = ${number})
      order by id limit 3`);
    return rows;
  };

  async function shipbob(c: Context, orgId: string, settings: ShopSettings) {
    const secret = settings.shipping.shipbobWebhookSecret;
    if (!secret) return c.json({ error: "unauthorized" }, 401);
    const raw = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (!raw) return c.json({ error: "the request body is too large" }, 413);
    const headers = headersOf(c);
    if (!verifyShipBobWebhook(raw, headers, secret)) return c.json({ error: "unauthorized" }, 401);
    let payload: unknown;
    try { payload = JSON.parse(raw.toString("utf8")); }
    catch { return c.json({ error: "invalid JSON" }, 400); }
    let input;
    try { input = parseShipBobWebhook(payload, headers["shipbob-topic"] ?? headers["x-shipbob-topic"]); }
    catch (error) {
      if (error instanceof FulfillmentPortError) return c.json({ error: error.message }, 400);
      throw error;
    }
    if (!input || (!input.events.length && !input.tracking.number)) return c.json(ignored);
    return withOrg(orgId, async () => {
      const rows = await candidates(orgId, "shipbob", { id: input.referenceId, providerRef: input.providerRef });
      if (!rows.length) return c.json(ignored);
      // reference_id is ours and exact; ShipBob's order id only stands in when the reference is missing or names nothing.
      const target = rows.find(r => r.id === input.referenceId?.toLowerCase()) ?? (rows.length === 1 ? rows[0] : null);
      if (!target) {
        logger.warn("webhook.shipping.ambiguous", { orgId, provider: "shipbob" });
        return c.json({ ok: true, ambiguous: true, recorded: 0 });
      }
      const done = await apply(orgId, "shipbob", target, input.tracking, { trackingNumber: input.tracking.number, events: input.events }, new Date());
      if (done === null) return c.json(ignored);
      if (done.recorded || done.trackingUpdated) sendQueued(orgId);
      return c.json({ ok: true, ...done });
    });
  }

  async function shipstation(c: Context, orgId: string, settings: ShopSettings) {
    const { shipstationApiKey: apiKey, shipstationApiSecret: apiSecret, shipstationWebhookToken: token, shipstationWebhookSecret: relay } = settings.shipping;
    // Nothing that could verify a delivery, or no credentials to fetch what it names: refused before the body is read.
    if ((!token && !relay) || !apiKey || !apiSecret) return c.json({ error: "unauthorized" }, 401);
    const raw = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (!raw) return c.json({ error: "the request body is too large" }, 413);
    const headers = headersOf(c);
    // The callback token and the relay's HMAC are separate secrets, each checked only against its own setting.
    const byToken = Boolean(token) && verifyShipStationWebhookToken(c.req.query("token"), token!);
    const byRelay = !byToken && Boolean(relay) && Boolean(headers["x-archway-shipping-signature"]) && verifyShipStationWebhook(raw, headers, relay!);
    if (!byToken && !byRelay) return c.json({ error: "unauthorized" }, 401);
    let payload: unknown;
    try { payload = JSON.parse(raw.toString("utf8")); }
    catch { return c.json({ error: "invalid JSON" }, 400); }
    let notify;
    try {
      const hook = parseShipStationWebhook(payload);
      if (!hook) return c.json(ignored);
      const seams = options() ?? {};
      notify = await fetchShipStationShipNotify(hook.resourceUrl, { apiKey, apiSecret, allowedOrigin: seams.shipstationOrigin, fetch: seams.fetch, timeoutMs: 10_000 });
    } catch (error) {
      if (!(error instanceof FulfillmentPortError)) throw error;
      logger.warn("webhook.shipping.shipstation_refused", { orgId, code: error.code, reason: error.message });
      // ShipStation down: let it retry. A resource_url off ShipStation's origin, or credentials it refuses: no retry will help.
      return error.code === "unavailable" ? c.json({ error: "ShipStation is unavailable" }, 503) : c.json({ error: error.message }, 400);
    }
    if (!notify.length) return c.json(ignored);
    return withOrg(orgId, async () => {
      let recorded = 0;
      let trackingUpdated = 0;
      let matched = 0;
      let ambiguous = 0;
      const now = new Date();
      for (const shipment of notify) {
        const rows = await candidates(orgId, "shipstation", { id: shipment.orderKey, providerRef: shipment.orderId, trackingNumber: shipment.tracking.number });
        const target = rows.find(r => r.id === shipment.orderKey?.toLowerCase()) ?? (rows.length === 1 ? rows[0] : null);
        if (!rows.length) continue;
        if (!target) { ambiguous++; continue; }
        matched++;
        const done = await apply(orgId, "shipstation", target, shipment.tracking, { trackingNumber: shipment.tracking.number, events: shipment.events }, now);
        recorded += done?.recorded ?? 0;
        if (done?.trackingUpdated) trackingUpdated++;
      }
      if (ambiguous) logger.warn("webhook.shipping.ambiguous", { orgId, provider: "shipstation", count: ambiguous });
      if (recorded || trackingUpdated) sendQueued(orgId);
      if (!matched) return c.json(ambiguous ? { ok: true, ambiguous: true, recorded: 0 } : ignored);
      return c.json({ ok: true, recorded, trackingUpdated });
    });
  }

  /** A verified carrier tracking push for one shop, in its scope: matched to one active fulfilment by tracking number and carrier, then recorded. */
  async function recordTracking(c: Context, orgId: string, provider: string, input: NonNullable<ReturnType<typeof parseEasyPostWebhook>>) {
    const number = input.trackingNumber;
    const { rows: candidates } = await db.execute<{ id: string; tracking_company: string | null }>(sql`select id, tracking_company from base.cm__fulfillments where org_id = ${orgId}
      and status in ('pending','open','success') and upper(regexp_replace(tracking_number, '[[:space:]-]+', '', 'g')) = ${number}`);
    const detected = detectCarrier(number)?.carrier;
    const rows = candidates.filter(f => {
      const carrier = carrierByCompany(f.tracking_company) ?? detected;
      return !carrier || carrier.key === input.carrierKey;
    });
    if (!rows.length) return c.json(ignored);
    if (rows.length > 1) {
      logger.warn("webhook.shipping.ambiguous", { orgId, provider });
      return c.json({ ok: true, ambiguous: true, recorded: 0 });
    }
    const now = new Date();
    const recorded = await withTx(db, async (tx) => {
      let count = 0;
      for (const event of input.events) {
        if (event.happenedAt.getTime() > now.getTime() + MAX_EVENT_SKEW_MS) continue;
        // Polling and pushes share the carrier's deduplication namespace.
        const result = await recordShipmentEvent(tx, orgId, rows[0].id, event, input.carrierKey, event.externalId, now, number);
        if (result.event) count++;
      }
      return count;
    }, { orgId }).catch(error => {
      if (error instanceof UserError && error.status === 409) return null;
      throw error;
    });
    if (recorded === null) return c.json(ignored);
    if (recorded) sendQueued(orgId);
    return c.json({ ok: true, recorded });
  }

  /**
   * A carrier's postage adjustment, from a verified EasyPost event, for the shop's purchased label through `provider` that the shipment names: one ledger entry
   * per adjustment (src/fulfillment/label-ledger.ts recordCarrierAdjustment), so a repeated delivery changes nothing. An event that names no label of the shop's,
   * or an amount the label's currency cannot hold, is acknowledged and changes nothing.
   */
  async function recordAdjustment(c: Context, orgId: string, provider: string, adjustment: NonNullable<ReturnType<typeof parseEasyPostAdjustment>>) {
    const done = await withTx(db, async (tx) => {
      const [label] = await tx.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.provider, provider),
        or(eq(shippingLabels.providerLabelId, adjustment.providerLabelId), eq(shippingLabels.providerShipmentId, adjustment.providerLabelId)),
        inArray(shippingLabels.status, ["purchased", "purchased_unreadable"]))).for("update");
      if (!label) return null;
      // An adjustment in a currency the label was not bought in is not one this ledger can hold: acknowledged, so the carrier does not send it for ever.
      if (adjustment.currency && label.currency && adjustment.currency !== label.currency) return null;
      let amountMinor: bigint;
      try { amountMinor = toMinor(adjustment.amount, label.currency ?? adjustment.currency ?? ""); }
      catch (error) {
        if (error instanceof CurrencyError) return null;
        throw error;
      }
      if (amountMinor === 0n) return null;
      return recordCarrierAdjustment(tx, label, { amountMinor, currency: adjustment.currency, providerReference: adjustment.reference, reason: adjustment.reason,
        declaredWeightGrams: adjustment.declaredWeightGrams, actualWeightGrams: adjustment.actualWeightGrams });
    }, { orgId });
    if (!done) return c.json(ignored);
    if (done.created) sendQueued(orgId);
    return c.json({ ok: true, adjusted: done.created });
  }

  /**
   * POST /webhooks/shipping/platform/:provider: Archway Shipping's managed accounts (src/fulfillment/managed-shipping.ts). One endpoint serves every
   * shop, so the platform's own secret verifies the delivery first, and only then does the account the event names (user_id and mode) name the shop.
   * An event that names no managed account is acknowledged and changes nothing.
   */
  app.post("/webhooks/shipping/platform/:provider", async (c) => {
    if (c.req.param("provider") !== "easypost") return c.json({ error: "not found" }, 404);
    const env = options()?.env ?? process.env;
    const secret = env.ARCHWAY_SHIPPING_WEBHOOK_SECRET?.trim();
    if (!secret) return c.json({ error: "managed shipping endpoint unavailable" }, 503);
    const raw = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (!raw) return c.json({ error: "the request body is too large" }, 413);
    if (!verifyEasyPostWebhook(raw, c.req.raw.headers, secret)) return c.json({ error: "unauthorized" }, 401);
    let payload: unknown;
    try { payload = JSON.parse(raw.toString("utf8")); }
    catch { return c.json({ error: "invalid JSON" }, 400); }
    const event = parseEasyPostAccountEvent(payload);
    if (!event) return c.json(ignored);
    const orgId = await shippingAccountOrg(db, "easypost_managed", event.mode, event.accountId);
    if (!orgId) return c.json(ignored);
    setOrgId(orgId);
    return withOrg(orgId, async () => {
      if (event.refund) {
        const voided = await recordManagedRefund(db, orgId, event.refund);
        if (voided) sendQueued(orgId);
        return c.json({ ok: true, voided });
      }
      const adjustment = parseEasyPostAdjustment(payload);
      if (adjustment) return recordAdjustment(c, orgId, MANAGED, adjustment);
      const input = parseEasyPostWebhook(payload);
      return input?.events.length ? recordTracking(c, orgId, "archway_shipping", input) : c.json(ignored);
    });
  });

  app.post("/webhooks/shipping/:provider/:orgId", async (c) => {
    const { provider, orgId: name } = c.req.param();
    if (!isProvider(provider)) return c.json({ error: "not found" }, 404);
    const scoped = orgInScope();
    const orgId = scoped ?? await resolveShippingWebhookShop(db, name);
    if (!orgId || orgId !== name.toLowerCase()) return c.json({ error: "not found" }, 404);
    setOrgId(orgId);
    const settings = scoped ? shopSettings(orgId) : await loadShopSettings(db, orgId);
    if (provider === "shipbob") return shipbob(c, orgId, settings);
    if (provider === "shipstation") return shipstation(c, orgId, settings);
    const adapter = trackers[provider];
    const secret = settings.shipping[adapter.secret];
    if (!secret) return c.json({ error: "unauthorized" }, 401);
    const raw = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (!raw) return c.json({ error: "the request body is too large" }, 413);
    if (!adapter.verify(raw, c.req.raw.headers, secret)) return c.json({ error: "unauthorized" }, 401);
    let payload: unknown;
    try { payload = JSON.parse(raw.toString("utf8")); }
    catch { return c.json({ error: "invalid JSON" }, 400); }
    if (provider === "easypost") {
      const adjustment = parseEasyPostAdjustment(payload);
      if (adjustment) return withOrg(orgId, () => recordAdjustment(c, orgId, "easypost", adjustment));
    }
    const input = adapter.parse(payload);
    if (!input?.events.length) return c.json(ignored);

    return withOrg(orgId, () => recordTracking(c, orgId, provider, input));
  });
  return app;
}
