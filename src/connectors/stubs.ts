// Stub adapters for the four new ports. Each builds the request its vendor documents (URL, headers, body) and hands it to an injected transport; the
// default transport sends nothing. They remember what they were asked, by idempotency key, so a repeat is answered from memory and is not sent again.
// The request shapes follow each vendor's public API reference as written when these were made and were not exercised against a vendor sandbox
// (no outside call is allowed here): the real adapter's first job is to check them there.
import { majorUnits } from "../format.ts";
import type { ProviderRequest, ServerTransport } from "../serverevents/port.ts";
import { noNetwork } from "../serverevents/port.ts";
import type {
  Address, ConnectorResult, ConsentChange, FulfilmentOrder, FulfilmentPort, FulfilmentStatus, MarketingEvent, MarketingPort, Notice, NotificationPort, SupportPort, Ticket,
} from "./ports.ts";

/** A built request: the serverevents port's ProviderRequest, with the method when it is not POST. */
export type ConnectorRequest = ProviderRequest & { method?: "GET" | "POST" };
export type Transport = (request: ConnectorRequest) => Promise<{ status: number; body?: unknown }>;
/** The default: nothing leaves the process, and every request is accepted. */
export const nullTransport: Transport = async (request) => ({ ...(await noNetwork(request)), body: undefined });

const failed = (error: string, retryable: boolean): ConnectorResult<never> => ({ ok: false, error, retryable });
const bad = (error: string) => failed(error, false);

/** Sends a request and reads the status the way every adapter must: 2xx is ok, 429 and 5xx and a thrown error are retryable, any other status is not. */
export async function send(transport: Transport, request: ConnectorRequest): Promise<ConnectorResult<{ body: unknown }>> {
  try {
    const { status, body } = await transport(request);
    if (status >= 200 && status < 300) return { ok: true, body };
    return failed(`HTTP ${status}`, status === 429 || status >= 500);
  } catch (error) {
    return failed(`${(error as Error).name}: ${(error as Error).message}`.slice(0, 300), true);
  }
}

/** Remembers the first answer for a key, so a repeat of a call returns it without a second request. */
function once<T>() {
  const seen = new Map<string, T>();
  return async (key: string, run: () => Promise<T>) => {
    const have = seen.get(key);
    if (have) return have;
    const made = await run();
    if ((made as { ok?: boolean }).ok) seen.set(key, made);
    return made;
  };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---- ShipBob (fulfilment) -----------------------------------------------------------------------------

const shipBobRecipient = (a: Address) => ({
  name: a.name, ...(a.email ? { email: a.email } : {}), ...(a.phone ? { phone_number: a.phone } : {}),
  address: { address1: a.address1, ...(a.address2 ? { address2: a.address2 } : {}), city: a.city, state: a.region ?? "", country: a.countryCode, zip_code: a.postalCode },
});

export function shipBobStub(cfg: { token: string; channelId: string }, transport: Transport = nullTransport): FulfilmentPort {
  const submitted = once<ConnectorResult<{ externalId: string }>>();
  const headers = { authorization: `Bearer ${cfg.token}`, "content-type": "application/json", shipbob_channel_id: cfg.channelId };
  return {
    provider: "shipbob",
    async submitOrder(order: FulfilmentOrder, key) {
      if (!order.reference || !order.lines.length || order.lines.some((l) => !l.sku || !(l.quantity > 0))) return bad("an order needs a reference and lines with a sku and a quantity");
      if (!order.recipient.address1 || !order.recipient.countryCode) return bad("the recipient needs an address and a country");
      return submitted(key, async () => {
        const body = {
          reference_id: order.reference, order_number: order.number, type: "DTC", shipping_method: order.shippingMethod ?? "Standard", recipient: shipBobRecipient(order.recipient),
          products: order.lines.map((l) => ({ reference_id: l.sku, sku: l.sku, quantity: l.quantity, name: l.title, unit_price: l.unitPriceMinor === undefined ? undefined : majorUnits(Math.round(l.unitPriceMinor), order.currency) })),
        };
        const res = await send(transport, { url: "https://api.shipbob.com/2.0/order", headers: { ...headers, "idempotency-key": key }, body });
        if (!res.ok) return res;
        const id = (res.body as { id?: number | string } | undefined)?.id;
        return { ok: true, externalId: String(id ?? `shipbob-${key}`) };
      });
    },
    async cancelOrder(externalId, key) {
      if (!externalId) return bad("an external id is required");
      const res = await send(transport, { url: `https://api.shipbob.com/2.0/order/${encodeURIComponent(externalId)}:cancel`, headers: { ...headers, "idempotency-key": key }, body: {} });
      return res.ok ? { ok: true } : res;
    },
    async status(externalId) {
      if (!externalId) return bad("an external id is required");
      const res = await send(transport, { url: `https://api.shipbob.com/2.0/order/${encodeURIComponent(externalId)}`, headers, method: "GET", body: null });
      if (!res.ok) return res;
      const raw = res.body as { status?: string; shipments?: { tracking?: { tracking_number?: string } }[] } | undefined;
      const map: Record<string, FulfilmentStatus> = { Processing: "processing", Completed: "fulfilled", Cancelled: "cancelled", Exception: "exception" };
      return { ok: true, status: map[raw?.status ?? ""] ?? "pending", trackingNumber: raw?.shipments?.[0]?.tracking?.tracking_number };
    },
  };
}

// ---- Klaviyo (marketing) -------------------------------------------------------------------------------

export function klaviyoStub(cfg: { apiKey: string; revision?: string; listId?: string }, transport: Transport = nullTransport): MarketingPort {
  const headers = { authorization: `Klaviyo-API-Key ${cfg.apiKey}`, revision: cfg.revision ?? "2024-10-15", "content-type": "application/vnd.api+json", accept: "application/vnd.api+json" };
  const tracked = once<ConnectorResult>();
  return {
    provider: "klaviyo",
    async trackEvent(e: MarketingEvent) {
      if (!e.eventId || !e.name) return bad("an event needs an id and a name");
      if (!EMAIL.test(e.email)) return bad("an event needs the customer's email");
      return tracked(`event:${e.eventId}`, async () => {
        const res = await send(transport, {
          url: "https://a.klaviyo.com/api/events", headers,
          body: { data: { type: "event", attributes: {
            properties: e.properties ?? {}, time: e.occurredAt.toISOString(), unique_id: e.eventId, ...(e.valueMinor === undefined ? {} : { value: majorUnits(Math.round(e.valueMinor), e.currency ?? "USD"), value_currency: e.currency }),
            metric: { data: { type: "metric", attributes: { name: e.name } } }, profile: { data: { type: "profile", attributes: { email: e.email } } },
          } } },
        });
        return res.ok ? { ok: true } : res;
      });
    },
    async syncConsent(c: ConsentChange) {
      if (!EMAIL.test(c.email)) return bad("a consent change needs the customer's email");
      if (c.state === "subscribed" && !cfg.listId) return bad("a list id is needed to subscribe a profile");
      const subscribe = c.state === "subscribed";
      const res = await send(transport, subscribe
        ? { url: "https://a.klaviyo.com/api/profile-subscription-bulk-create-jobs", headers, body: { data: { type: "profile-subscription-bulk-create-job", attributes: {
          historical_import: false, profiles: { data: [{ type: "profile", attributes: { email: c.email, subscriptions: { email: { marketing: { consent: "SUBSCRIBED", consented_at: c.at.toISOString() } } } } }] } },
        relationships: { list: { data: { type: "list", id: cfg.listId } } } } } }
        : { url: "https://a.klaviyo.com/api/profile-subscription-bulk-delete-jobs", headers, body: { data: { type: "profile-subscription-bulk-delete-job", attributes: { profiles: { data: [{ type: "profile", attributes: { email: c.email } }] } }, ...(cfg.listId ? { relationships: { list: { data: { type: "list", id: cfg.listId } } } } : {}) } } });
      return res.ok ? { ok: true } : res;
    },
  };
}

// ---- Gorgias (support) ----------------------------------------------------------------------------------

export function gorgiasStub(cfg: { domain: string; email: string; apiKey: string }, transport: Transport = nullTransport): SupportPort {
  const created = once<ConnectorResult<{ externalId: string }>>();
  const basic = Buffer.from(`${cfg.email}:${cfg.apiKey}`).toString("base64");
  return {
    provider: "gorgias",
    async createTicket(t: Ticket) {
      if (!t.reference || !t.subject || !t.body) return bad("a ticket needs a reference, a subject and a body");
      if (!EMAIL.test(t.email)) return bad("a ticket needs the customer's email");
      return created(t.reference, async () => {
        const res = await send(transport, {
          url: `https://${cfg.domain}.gorgias.com/api/tickets`, headers: { authorization: `Basic ${basic}`, "content-type": "application/json" },
          body: {
            external_id: t.reference, channel: "api", via: "api", subject: t.subject, customer: { email: t.email, ...(t.name ? { name: t.name } : {}) },
            messages: [{ channel: "api", via: "api", from_agent: false, sender: { email: t.email }, subject: t.subject, body_text: t.body }],
            ...(t.orderNumber ? { meta: { order_number: t.orderNumber } } : {}),
          },
        });
        if (!res.ok) return res;
        return { ok: true, externalId: String((res.body as { id?: number } | undefined)?.id ?? `gorgias-${t.reference}`) };
      });
    },
  };
}

// ---- Slack (notifications) --------------------------------------------------------------------------------

const ICON = { info: ":information_source:", warning: ":warning:", critical: ":rotating_light:" } as const;

/** Slack's incoming webhook: the URL is the secret, so it goes nowhere but the request's URL. */
export function slackStub(cfg: { webhookUrl: string }, transport: Transport = nullTransport): NotificationPort {
  const posted = once<ConnectorResult>();
  return {
    provider: "slack",
    async notify(n: Notice) {
      if (!n.id || !n.title || !n.text) return bad("a notice needs an id, a title and a text");
      if (!/^https:\/\/hooks\.slack\.com\//.test(cfg.webhookUrl)) return bad("the webhook address is not a Slack webhook");
      return posted(n.id, async () => {
        const res = await send(transport, {
          url: cfg.webhookUrl, headers: { "content-type": "application/json" },
          body: { text: `${ICON[n.level]} ${n.title}`, blocks: [
            { type: "header", text: { type: "plain_text", text: n.title.slice(0, 150) } },
            { type: "section", text: { type: "mrkdwn", text: n.text.slice(0, 2900) + (n.link ? `\n<${n.link}|Open>` : "") } },
          ] },
        });
        return res.ok ? { ok: true } : res;
      });
    },
  };
}

export type { ServerTransport };
