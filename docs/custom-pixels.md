# Custom pixels and storefront event bridge

Built-in custom pixels and the checkout Google Tag Manager (GTM) container run in opaque-origin sandboxed iframes on the **checkout and thank-you pages only**. Because Archway Commerce is headless and does not serve your storefront HTML, pre-checkout events (`page_viewed`, `product_viewed`, `collection_viewed`, `search_submitted`, `product_added_to_cart`) come from your storefront through the collector API (`POST /api/collect`) and your storefront's own event bridge.

## Where custom pixels run

Each connected pixel executes inside its own `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` loaded from `GET /checkouts/pixels/:orgId/:pixelId` (`src/checkout/assets/pixels.js` and `src/pixels/custom.ts`). Without `allow-same-origin`, the iframe has an opaque origin (`"null"`). It cannot read the checkout DOM, payment inputs, cookies, or web storage directly, and its Content Security Policy restricts scripts, fetches, and images to the HTTPS hostnames the shop owner explicitly allows.

Built-in custom pixels receive events only on hosted checkout and thank-you pages. If you need third-party tags or analytics on catalog, product, search, or cart pages, use the [storefront bridge for pre-checkout funnel events](#storefront-bridge-for-pre-checkout-funnel-events) below.

## What a checkout pixel can and cannot do

A custom pixel uses Shopify's custom pixel callback signature with four objects injected by `src/checkout/assets/pixel-runtime.js`.

- `analytics.subscribe(name, callback)` for standard checkout events (`checkout_started`, `checkout_contact_info_submitted`, `checkout_address_info_submitted`, `checkout_shipping_info_submitted`, `payment_info_submitted`, `checkout_completed`, `checkout_block_viewed`, `checkout_block_interacted`), `all_standard_events`, or `all_events`. Events emitted before the pixel boots are buffered (up to 20) and replayed in order. `checkout_error` stays on the checkout page and is never sent to custom pixels.
- `browser.cookie.get`, `browser.cookie.set`, `browser.localStorage`, `browser.sessionStorage` (all asynchronous), and `browser.sendBeacon` (implemented as a `keepalive` fetch inside the sandbox so the frame CSP governs destinations).
- `init`, containing `context` (the page URL without its query string or referrer), `data` (`shop.name` and `shop.paymentSettings.currencyCode`), and `customerPrivacy`.
- `customerPrivacy.subscribe("visitorConsentCollected", callback)`.

The checkout host (`pixelEvent` in `src/checkout/assets/pixels.js`) copies fields from an explicit allowlist.

| Always | Only when the pixel asks for marketing consent and the shopper gave it | Never |
| --- | --- | --- |
| Event `id`, `name`, `type`, `seq`, `timestamp`, `clientId`, and `context`; checkout `token`, `currencyCode`, totals, `discountApplications`, and `lineItems` (variant, SKU, product, price, allocations); `order.id` on `checkout_completed`; `block` fields on block events | `email`, `phone`, `shippingAddress`, `billingAddress`, and `order.customer` (`id`, `isFirstOrder`) | Checkout `attributes` and line `properties` (shopper-typed text), `checkout_error` reasons, card data, Stripe client secrets, cart keys, session IDs |

A pixel mounts only while the shopper's consent covers analytics plus every purpose the pixel requires (`marketing`, `preferences`, `saleOfData`). Withdrawing consent unmounts the iframe immediately. A malformed consent cookie counts as denied for every purpose. Global Privacy Control (`navigator.globalPrivacyControl === true`) forces `marketing` and `saleOfData` off.

`browser.cookie` can read a fixed allowlist of tracking cookies (`_fbp`, `_fbc`, `cje`, `_archway_cid`, `archway_cid`, `archwayai_uid`, `_ttp`, `_scid`, `_pin_unauth`, `_uetsid`, `_uetvid`, plus prefixes `_ga*`, `_gcl_*`, `ajs_*`) and any non-protected `cookieNames` listed by the owner. `_archway_cid`, `archway_cid`, and `archwayai_uid` are readable only. Protected cookies (other `archway*` cookies, `_cmp_*`, `_tracking_consent`, `_shopify*`, Stripe cookies, `__host-*`, `__secure-*`, and names containing `session`, `token`, `csrf`, `xsrf`, `auth`, `secret`, or ending in `sid`) are never readable or writable. Any cookie a pixel sets is forced to `Path=/; SameSite=Lax` (plus `; Secure` on HTTPS), host-only, with a maximum lifetime of 400 days.

Cookie writes enforce `cookieBudget` in `src/checkout/assets/pixels.js`. Names are limited to 64 characters and values to 256 characters. One pixel may write at most 10 new cookie names per page, and the host holds at most 20 pixel-writable cookies totaling 4,096 bytes across `document.cookie` (counting existing tracking cookies with those names). Updating an existing cookie with an equal or shorter value always fits, and deleting a cookie (`Max-Age=0`) is always allowed. If a write evicts or alters `archway_consent`, the host unmounts that pixel and blocks further cookie writes on that page. Each pixel's web storage is isolated under `archway-pixel:<pixelId>:` with at most 50 keys (128-character keys, 4,096-character values).

## How the sandbox is built

- The checkout page creates one hidden `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` per connected pixel. There is no `allow-same-origin`, `allow-forms`, `allow-popups`, or `allow-top-navigation`.
- Each frame loads `GET /checkouts/pixels/:orgId/:pixelId` with no cart, session, or token in the URL. Its response header sets `sandbox allow-scripts; default-src 'none'`, SHA-256 hashes for the runtime and wrapped pixel scripts plus the owner's `allowedDomains` in `script-src`, `allowedDomains` only in `connect-src` and `img-src`, `'none'` for `frame-src`, `child-src`, `worker-src`, `form-action`, and `base-uri`, and `frame-ancestors 'self'`. Neither `unsafe-inline` nor `unsafe-eval` is permitted.
- The host and frame communicate over a single `MessageChannel`. The parent answers `archway:pixel:ready` once, only when `event.origin === "null"` and `event.source` matches the frame's `contentWindow`. Messages are capped at 8,192 characters and 50 calls per second per pixel (including dropped or refused messages). Three rate-limit strikes in separate seconds unmount the pixel. A second iframe `load` event also unmounts the pixel.
- The checkout page's own CSP adds only `frame-src 'self'` when at least one pixel is connected. The page loads `pixels.js` before `checkout.js` or `thanks.js` so no early event is missed.
- The server validates pixel specs on save, approval execution, connection, and render. Pixel code cannot contain `</script` or `<!--`. Every allowed domain must be a public lowercase HTTPS DNS hostname without wildcards, ports, paths, IP addresses, or internal suffixes.

`src/checkout/pixels-sandbox.test.ts` tests these boundaries in Chromium and WebKit against hostile pixel scripts.

## Storefront bridge for pre-checkout funnel events

To track pre-checkout storefront events and keep consent consistent into hosted checkout, run a small bridge on your storefront using [`@archway-ai/pixel`](../packages/pixel/README.md) (or plain `fetch` and `navigator.sendBeacon`) together with the engine's privacy and collector endpoints (`src/collect/routes.ts`).

### Endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /api/privacy-settings` | `X-Shopify-Storefront-Access-Token`, `Shopify-Storefront-Private-Token`, or `?token=` | Reads the shop's consent banner, opt-out regions, labels, theme colors, and `version`. Cached for 60 seconds (`Cache-Control: public, max-age=60`). |
| `POST /api/consent` | Storefront token header, `token` in JSON body, or verified shop host | Appends a shopper consent record (`archway.consent_record.v1`, max 32 KiB) and returns `202 { accepted, duplicate }`. When `categories.analytics` is `false`, clears `_archway_cid`, `_archway_cid_server`, and `archway_cid`. |
| `POST /api/collect` | Storefront token header or `token` in JSON body | Ingests up to 100 standard events per batch (max 512 KiB) when `consent.analytics === true`, filters bots, strips PII and non-allowlisted query params, returns `202 { accepted, duplicates, rejected }`, and sets first-party `_archway_cid` and `_archway_cid_server=1` cookies when absent. |

### Drop-in storefront bridge pattern

Load privacy settings on your storefront, send consent changes to `POST /api/consent`, mirror the decision in the `archway_consent` cookie when your storefront and checkout share a domain (see [checkout-shop-domain.md](checkout-shop-domain.md)), and publish pre-checkout events through `createPixel`.

```ts
import { createPixel } from "@archway-ai/pixel";

const API_ORIGIN = "https://shop.example.com"; // or your Commerce engine origin
const STOREFRONT_TOKEN = "<public-storefront-token>";

type ConsentChoice = {
  analytics: boolean;
  marketing: boolean;
  preferences: boolean;
  saleOfData: boolean;
};

// 1. Fetch shop privacy configuration to decide whether to show your banner.
export async function loadPrivacySettings() {
  const res = await fetch(`${API_ORIGIN}/api/privacy-settings`, {
    headers: { "X-Shopify-Storefront-Access-Token": STOREFRONT_TOKEN },
  });
  if (!res.ok) throw new Error(`privacy-settings failed: ${res.status}`);
  return res.json();
}

// 2. Create the storefront pixel targeting POST /api/collect.
export const pixel = createPixel({
  endpoint: `${API_ORIGIN}/api/collect`,
  token: STOREFRONT_TOKEN,
  store: {
    get: (key) => window.localStorage.getItem(key),
    set: (key, value) => window.localStorage.setItem(key, value),
  },
});

// Optional: subscribe storefront-side third-party tags to the same event bus.
// Gate ad tags on consent before loading vendor scripts.
pixel.analytics.subscribe("product_viewed", (event) => {
  if (!pixel.consent.marketing) return;
  // Forward event.data.productVariant to your storefront vendor tag here.
});

// 3. Apply a consent choice, persist the shared cookie, and audit via POST /api/consent.
export async function applyConsent(
  choice: ConsentChoice,
  meta: {
    action: "accept_all" | "reject_all" | "custom" | "withdraw" | "load" | "gpc";
    source: "banner" | "api" | "cookie" | "default";
    region: string | null;
    regionRule: string;
    consentModel: "opt-in" | "opt-out";
    policyRevision: string;
  },
) {
  const gpc = (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
  const effective = {
    analytics: choice.analytics === true,
    marketing: choice.analytics === true && choice.marketing === true && !gpc,
    preferences: choice.analytics === true && choice.preferences === true,
    sale_of_data: choice.analytics === true && choice.saleOfData === true && !gpc,
  };

  pixel.consent.set(effective.analytics, effective.marketing);

  // Share consent with hosted checkout when storefront and checkout share an origin or parent domain.
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  const cookieValue = encodeURIComponent(JSON.stringify({
    analytics: effective.analytics,
    marketing: effective.marketing,
    preferences: effective.preferences,
    saleOfData: effective.sale_of_data,
  }));
  document.cookie = `archway_consent=${cookieValue}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;

  const consentScope = !effective.analytics
    ? "denied"
    : effective.marketing
      ? "marketing"
      : "analytics";

  await fetch(`${API_ORIGIN}/api/consent`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Storefront-Access-Token": STOREFRONT_TOKEN,
    },
    body: JSON.stringify({
      schema: "archway.consent_record.v1",
      request_id: crypto.randomUUID(),
      occurred_at: new Date().toISOString(),
      client_id: effective.analytics ? pixel.clientId : null,
      action: meta.action,
      source: meta.source,
      categories: effective,
      choice: {
        analytics: choice.analytics,
        marketing: choice.marketing,
        preferences: choice.preferences,
        sale_of_data: choice.saleOfData,
      },
      consent_scope: consentScope,
      region: meta.region,
      region_rule: meta.regionRule,
      consent_model: meta.consentModel,
      policy_revision: meta.policyRevision,
      gpc,
      library: { name: "storefront-bridge", version: "1.0.0" },
    }),
  });
}
```

### Pre-checkout funnel events

Publish standard events from your storefront routes and cart handlers using the payload shapes from `packages/pixel/src/types.ts`. Until analytics consent is granted, `@archway-ai/pixel` buffers events in memory and sends nothing to `/api/collect`. Denying consent discards the buffer.

```ts
// Page view (every route transition)
pixel.analytics.publish("page_viewed", {});

// Collection page
pixel.analytics.publish("collection_viewed", {
  collection: {
    id: "gid://shopify/Collection/123",
    title: "Summer",
    productVariants: [variant],
  },
});

// Search results
pixel.analytics.publish("search_submitted", {
  searchResult: {
    query: "linen shirt",
    productVariants: [variant],
  },
});

// Product detail page
pixel.analytics.publish("product_viewed", {
  productVariant: {
    id: "gid://shopify/ProductVariant/456",
    title: "Medium / Sand",
    sku: "LINEN-M",
    price: { amount: 68, currencyCode: "USD" },
    product: {
      id: "gid://shopify/Product/789",
      title: "Linen Shirt",
      vendor: "Archway Demo",
      type: "Shirts",
      url: "/products/linen-shirt",
    },
  },
});

// Add to cart
pixel.analytics.publish("product_added_to_cart", {
  cartLine: {
    quantity: 1,
    cost: { totalAmount: { amount: 68, currencyCode: "USD" } },
    merchandise: variant,
  },
});
```

You can also emit `product_removed_from_cart` and `cart_viewed` through the same `pixel.analytics.publish` call. Once the shopper enters hosted checkout, the checkout tracker and any connected custom pixels take over automatically, reading the shared `archway_consent` (or Shopify `_cmp_a`) cookie and `_archway_cid` client ID.

## GTM

The GTM pixel is a pixel row of kind `gtm` with `{ containerId, serverUrl, emitGa4Events }` and no code. Archway generates its code inside the same checkout sandbox. It pushes Consent Mode v2 defaults (all denied except `security_storage`) before loading `gtm.js` from `www.googletagmanager.com` (or `serverUrl`), applies the shopper's consent, and pushes each checkout event into `dataLayer`. With `emitGa4Events` enabled, it also emits GA4 ecommerce events (`begin_checkout`, `add_shipping_info`, `add_payment_info`, `purchase`). GTM's script host is allowed automatically. List every destination host that your GTM tags call (such as `region1.google-analytics.com`) in `allowedDomains`.

## Admin and API

**Settings > Customer events > Custom pixels** lists the shop's pixels. Only an owner can edit them. The Admin REST API lives under `/admin/v1/orgs/:orgId/custom-pixels`.

| Route | Action |
| --- | --- |
| `GET /custom-pixels` | Read every pixel with its `id` and `version` (staff may read) |
| `PUT /custom-pixels` | `cm.pixel.update` (matches by `id` then `name`, adds or updates, keeps omitted pixels) |
| `POST /custom-pixels` | `cm.pixel.create` (creates one disconnected pixel) |
| `PATCH /custom-pixels/:id` | `cm.pixel.update` |
| `POST /custom-pixels/:id/connect`, `/disconnect` | `cm.pixel.connect`, `cm.pixel.disconnect` |
| `DELETE /custom-pixels/:id` | `cm.pixel.delete` |

All five write actions carry `ownerOnly` (`src/governance/actions.ts`). An owner acts directly. Staff and apps are refused. An agent key may request a change, and the request runs only after an owner of the shop approves it.

- **Standalone mode.** Governance holds an agent request for a person regardless of policy level, and only an owner may approve it.
- **Base mode.** Commerce requests a human approval hold (`requireApproval`). If Base policy would execute without human approval (level 2 or 3), Commerce refuses the request with `approval_hold_unavailable`. An owner approves through `/approvals/:id/approve` or in Base, identifying the owner's Commerce key ID.
- **Execution check.** In both modes (`requireOwnerApproval` in `src/governance/run.ts`), the executor verifies that the requester is an owner or an agent approved by an active, unrevoked owner key for that shop. Otherwise it fails with `owner_approval_required`. A shop holds at most 20 pixels. Each change increments the pixel's version and emits `shop/update` without including pixel source code.

## App pixel settings

Install a single custom pixel extension from an app source before calling `webPixelCreate`. The app passes `webPixel.settings` as a JSON object or JSON string encoding an object (at most 16 KiB and 12 nesting levels). The extension reads the object as `settings` inside the checkout sandbox. Store public values only, because anyone loading the frame can read them.

```js
analytics.subscribe("checkout_completed", (event) => {
  console.log(settings.accountID, event.name);
});
```

The app needs `read_pixels` to query its binding, `write_pixels` to delete it, and both `write_pixels` and `read_customer_events` to create or replace its settings. Creation leaves the connection decision with the merchant. Revoking `read_customer_events` stops delivery for a configured extension. Deleting the binding disconnects the extension and retires the binding ID. If an upgrade adds another extension, the existing binding stays active, while creating a new binding with multiple candidate extensions fails.

Archway validates the JSON object and its size, and does not interpret Shopify TOML settings definitions.

## Runbook

- **Add a pixel.** As an owner, open **Settings > Customer events > Add custom pixel**. Paste the code, list every domain it loads from or sends to, choose required consent purposes, save, and connect.
- **Pixel does not fire.** Open checkout with the browser console. CSP errors name any missing domain to add to `allowedDomains`. Pixels requiring consent mount only after the shopper grants those purposes.
- **Stop a pixel immediately.** Disconnect or delete it. The next page load omits the iframe, and its sandbox URL returns `404`.
- **Agent pixel change.** Open **Approvals**. Only an owner can approve the request.

## Known limits

- A frame can attempt self-navigation. The checkout page's `frame-src` (its own origin and Stripe frame hosts) blocks navigation to other hosts in Chromium and WebKit, and the host removes any frame that fires a second `load` event.
- Browser CSP cannot block every side channel. WebRTC and speculative DNS lookups for listed hosts are not governed by `connect-src` in all browsers.
- In an opaque origin, GTM cannot persist its own cookies across pages. GTM tags that require custom HTML or custom JavaScript variables need `unsafe-inline` or `unsafe-eval`, which stay disabled.
- WebKit allows `<link rel="preload" as="fetch">` inside the sandbox to request an unlisted host (observed in WebKit sandbox tests, not Chromium). The sandbox still holds no access to the parent page, cookies, or storage.
- Not built: `checkout.transactions` and `checkout.localization` in checkout pixel payloads, and a Web Worker runtime for app pixels.
