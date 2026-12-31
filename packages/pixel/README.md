# @archway-ai/pixel

> **Workspace-private package (`"private": true`):** `@archway-ai/pixel` is licensed under Apache-2.0 and kept workspace-private in this monorepo (not published to npm). Inside this workspace, import from `@archway-ai/pixel` (or directly from `packages/pixel/src/index.ts`, `./ids`, `./types`); external storefronts can vendor or copy `packages/pixel/src/` (it has zero runtime dependencies).

Storefront analytics for Archway shops. It is Shopify's customer-events API, so code written for Shopify's Web Pixels runs unchanged:

```ts
import { createPixel } from "@archway-ai/pixel";
const { analytics, consent } = createPixel({ endpoint: "/api/collect", token: STOREFRONT_TOKEN });
analytics.subscribe("product_viewed", (event) => console.log(event.data.productVariant.title));
consent.set(true);                       // nothing leaves the browser before this
analytics.publish("page_viewed", {});
```

- Events: `page_viewed`, `product_viewed`, `collection_viewed`, `search_submitted`, `product_added_to_cart`, `product_removed_from_cart`, `cart_viewed`,
  `checkout_started`, `checkout_contact_info_submitted`, `checkout_address_info_submitted`, `checkout_shipping_info_submitted`, `payment_info_submitted`, `checkout_completed`.
  Payloads follow Shopify's (`id`, `name`, `timestamp`, `clientId`, `context`, `data`). `subscribe` also takes `all_standard_events` and `all_events`.
- Consent: with analytics consent unknown the events wait in a bounded queue; denied discards them; granted sends them. The client id and session are
  stored (through the `store` you pass) only after consent. Subscribers on the page see every event regardless.
- `event_id`: every event has one (`id`). `checkout_completed` uses `purchase_<orderId>`, the same id the server reports for that order
  (`src/serverevents`), so Meta, GA4, TikTok and Segment drop the duplicate.
- Wire: batches of up to 20 events, `POST /api/collect` as `{ token, sentAt, consent: { analytics: true, marketing }, events: [{ event_id, name, timestamp, clientId, sessionId, context, data }] }`.
  Sent with `sendBeacon` (as text/plain), falling back to `fetch` with `keepalive`.

No dependencies, and no network of its own in tests: `transport`, `store`, `now` and `context` are injected.
- URLs: the page address and the referrer are cleaned before they leave the browser and again in the collector. Only the origin, the path and the campaign
  parameters (`utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id`) stay; the fragment, any user name and every other query
  parameter are dropped. Advertising click ids (`gclid`, `fbclid`, `msclkid`, `ttclid` and the like) stay only while marketing consent is true
  (`consent.set(true, true)` or `consent.setMarketing(true)`); marketing consent is false until granted and ends when analytics consent does.
- Development without a consent banner: `createPixel({ ..., assumeConsent: true })` starts with analytics and marketing granted when you pass no
  `consent` gate. Pair it with the engine's `ARCHWAY_DEV_ASSUME_CONSENT=1` (preview and local only; a live deployment ignores it). A real gate,
  or `consent.set(false)`, still wins.
