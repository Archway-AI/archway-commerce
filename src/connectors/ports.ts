// The connector ports: what Commerce asks of the outside services a shop runs on. Each is a small interface with a stub adapter (stubs.ts) that builds
// the request the vendor documents and hands it to an injected transport; the default transport sends nothing. A real adapter later implements the same
// interface and passes the same contract tests (contract.ts).
//
// Ports other lanes made are used as they are, not copied:
//   tax        src/tax/status.ts          TaxStatusPort (Stripe Tax's settings and registrations)
//   analytics  src/serverevents/port.ts   ServerEventsAdapter (GA4, Meta, TikTok, Segment server-side events)
//   content    src/content/sections/source.ts  ContentSource (Archway's own content and Content Studio)
// and email has its transport in src/email/transport.ts. `Connectors` gathers them with the four new ports so one object says what a shop is wired to.
import type { ContentSource } from "../content/sections/source.ts";
import type { ServerEventsAdapter } from "../serverevents/port.ts";
import type { TaxStatusPort } from "../tax/status.ts";

/** What a connector call answers. `retryable` says whether trying the same call again can succeed (a timeout, a 429, a 5xx) or not (a 4xx, a bad input). */
export type ConnectorResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string; retryable: boolean };

// ---- fulfilment (ShipBob later) ----------------------------------------------------------------------

export type Address = { name: string; address1: string; address2?: string; city: string; region?: string; postalCode: string; countryCode: string; phone?: string; email?: string };
export type FulfilmentLine = { sku: string; quantity: number; title?: string; unitPriceMinor?: number };
export type FulfilmentOrder = { reference: string; number: string; currency: string; shippingMethod?: string; recipient: Address; lines: FulfilmentLine[] };
export type FulfilmentStatus = "pending" | "processing" | "fulfilled" | "cancelled" | "exception";

export interface FulfilmentPort {
  readonly provider: string;
  /** Sends an order to the warehouse. The same `idempotencyKey` twice makes one order there and answers the same `externalId`. */
  submitOrder(order: FulfilmentOrder, idempotencyKey: string): Promise<ConnectorResult<{ externalId: string }>>;
  cancelOrder(externalId: string, idempotencyKey: string): Promise<ConnectorResult>;
  status(externalId: string): Promise<ConnectorResult<{ status: FulfilmentStatus; trackingNumber?: string }>>;
}

// ---- marketing (Klaviyo) -------------------------------------------------------------------------------

export type MarketingEvent = { eventId: string; name: string; email: string; occurredAt: Date; valueMinor?: number; currency?: string; properties?: Record<string, unknown> };
export type ConsentChange = { email: string; state: "subscribed" | "unsubscribed"; source: string; at: Date };

export interface MarketingPort {
  readonly provider: string;
  /** Records a customer event (a placed order, a started checkout). `eventId` makes a repeat harmless. */
  trackEvent(event: MarketingEvent): Promise<ConnectorResult>;
  /** Tells the platform a profile's email marketing consent. Only a consent the customer gave is ever sent (the caller checks). */
  syncConsent(change: ConsentChange): Promise<ConnectorResult>;
}

// ---- support (Gorgias) -----------------------------------------------------------------------------------

export type Ticket = { reference: string; email: string; name?: string; subject: string; body: string; orderNumber?: string };

export interface SupportPort {
  readonly provider: string;
  /** Opens a ticket. The same `reference` twice opens one. */
  createTicket(ticket: Ticket): Promise<ConnectorResult<{ externalId: string }>>;
}

// ---- notifications (Slack) -------------------------------------------------------------------------------

export type Notice = { id: string; title: string; text: string; level: "info" | "warning" | "critical"; link?: string };

export interface NotificationPort {
  readonly provider: string;
  /** Posts a message to the shop's operators. The same `id` twice posts once. */
  notify(notice: Notice): Promise<ConnectorResult>;
}

// ---- the set -----------------------------------------------------------------------------------------------

export type Connectors = {
  fulfilment?: FulfilmentPort;
  marketing?: MarketingPort;
  support?: SupportPort;
  notifications?: NotificationPort;
  tax?: TaxStatusPort;
  analytics: ServerEventsAdapter[];
  content?: ContentSource;
};
