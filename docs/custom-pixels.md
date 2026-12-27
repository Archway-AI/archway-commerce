# Custom pixels and checkout GTM

A shop's owner can add JavaScript pixels and one Google Tag Manager (GTM) container to the checkout and thank-you pages. Each runs in its own sandbox: an iframe that cannot read the page, its payment form, its cookies or its storage, and that can only reach the domains its owner listed.

## What a pixel can and cannot do

A pixel is written against Shopify's custom pixel API. It gets four objects:

- `analytics.subscribe(name, callback)` for the six standard checkout events (`checkout_started`, `checkout_contact_info_submitted`, `checkout_address_info_submitted`, `checkout_shipping_info_submitted`, `payment_info_submitted`, `checkout_completed`), `all_standard_events` or `all_events`. Events sent before the pixel started are replayed in order.
- `browser.cookie.get` and `.set`, `browser.localStorage` and `browser.sessionStorage` (all asynchronous, as in Shopify), and `browser.sendBeacon`.
- `init`, with the shop's name and currency, the shopper's consent and the page's address without its query.
- `customerPrivacy.subscribe("visitorConsentCollected", callback)`.

What it receives is set by a field table in `src/checkout/assets/pixels.js` (`pixelEvent`):

| Always | Only when the pixel asks for marketing consent and the shopper gave it | Never |
| --- | --- | --- |
| The event id, name, time and client id; the checkout token, currency, amounts, discounts and lines (variant, SKU, product, price); the order id on `checkout_completed` | Email, phone, shipping and billing address, `order.customer` | Checkout attributes and line properties (what the shopper typed), error reasons, card data, the Stripe client secret, the cart key, the session id |

A pixel loads only when the shopper has given analytics consent and every purpose the pixel asks for (marketing, preferences, sale of data). A consent cookie that cannot be read counts as no.

`browser.cookie` reads a fixed list of tracking cookies (`_fbp`, `_fbc`, `_ga*`, `_gcl_*`, `ajs_*`, `_ttp`, `_scid`, `_pin_unauth`, `_uetsid`, `_uetvid`, `cje`, `archway_cid`, `archwayai_uid`) plus the names the owner added. Two Archway cookies are on that list, as the spec allows: `archway_cid` and `archwayai_uid` are readable, never writable. Every other Archway cookie, and session, consent and payment cookies, are never readable or writable, whatever the owner lists. A cookie a pixel sets is always `Path=/; SameSite=Lax; Secure`, at most 400 days, on the page's own host.

Cookie writes have a budget (`cookieBudget` in `pixels.js`). A value is at most 256 characters and a name at most 64. A pixel writes at most 10 new cookie names on one page. The host holds at most 20 cookies that a pixel could write, and at most 4,096 bytes of them, wherever they came from: the shop's own tracking cookies of those names (`_ga*`, `_fbp` and the rest) count too, so a shop that already has many leaves fewer new names for its pixels. Replacing a cookie with a value no longer than its own always fits. The page counts them from `document.cookie`, not from what it wrote itself, so many page loads cannot add up to the browser's per-site limit and make it evict the shop's own cookies. Replacing a cookie the host already has adds no name, and removing one is always allowed. A write over the budget is refused with an error to the pixel and nothing is written. If a write still changes or removes the consent cookie, no pixel writes a cookie on that page again and the writing pixel is removed. Storage is a separate area for each pixel (`archway-pixel:<id>:`), at most 50 keys.

## How the sandbox is built

- The checkout page adds one hidden `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` per connected pixel. Without `allow-same-origin` the frame's origin is opaque, so it has no cookies or storage and cannot reach the parent. There is no `allow-forms`, `allow-popups` or `allow-top-navigation`.
- The frame loads `GET /checkouts/pixels/:orgId/:pixelId`. Its URL holds no session, cart or token. The response has its own policy: `sandbox allow-scripts; default-src 'none'`, scripts only by SHA-256 hash (the runtime and the pixel's code) or from the listed hosts, `connect-src` and `img-src` only the listed hosts, and `frame-ancestors 'self'`. There is no `unsafe-inline` and no `unsafe-eval`, so `eval` and `new Function` throw.
- The parent and the frame talk through one `MessageChannel`. The frame says it is ready to the parent's origin; the parent answers only a message whose origin is `"null"` and whose source is that frame's window, once. The frame takes the first answer only from its parent window and the parent's origin. Every later message uses the port. Each message is capped at 8,192 characters and each pixel at 50 messages a second, counting the ones the host drops or refuses; a pixel that floods in three separate seconds is removed.
- The checkout page's own policy gains only `frame-src 'self'`, and only when the shop has a connected pixel. A shop without one gets exactly the page it had. The page loads `pixels.js` before `checkout.js` or `thanks.js`, so its listener is there for the first event.
- The engine checks every value when it is saved, when a held request runs, when a pixel is connected, and again before it serves or frames a pixel. Code may not contain `</script` or `<!--`. A domain must be a public DNS name: no wildcard, scheme other than https, port, path, IP address or internal name.

`src/checkout/pixels-sandbox.test.ts` proves this in Chromium and WebKit: a hostile pixel tries the parent, its DOM, the client secret, cookies, storage, `eval`, popups, top navigation, forms, nested frames, and `fetch`, `sendBeacon`, images, scripts and WebSockets to an unlisted host, and floods calls. None works, and nothing it can send holds a secret or what the shopper typed.

## GTM

The GTM pixel is a pixel row of kind `gtm` with `{ containerId, serverUrl, emitGa4Events }` and no code; Archway writes its code. It pushes Consent Mode v2 defaults (everything denied except security storage) before the container loads, then the shopper's answer, then loads `gtm.js` from `www.googletagmanager.com`, or from the tagging server when `serverUrl` is set. Each checkout event goes into `dataLayer`; with `emitGa4Events` the GA4 ecommerce events (`begin_checkout`, `add_shipping_info`, `add_payment_info`, `purchase`) go in beside them. GTM's host is allowed automatically. The hosts its tags send to (for GA4, `region1.google-analytics.com` and others) must be listed by the owner.

## Admin and API

Settings > Customer events > Custom pixels lists the pixels. Only an owner opens the editor. The API is under `/admin/v1/orgs/:orgId/custom-pixels`:

| Route | Action |
| --- | --- |
| `GET /custom-pixels` | read: every pixel, with its id and version (a staff person may read) |
| `PUT /custom-pixels` | `cm.pixel.update`: takes that document back. Each pixel is matched by id, then by name, and added or changed. A pixel left out is kept |
| `POST /custom-pixels` | `cm.pixel.create`: one pixel, disconnected |
| `PATCH /custom-pixels/:id` | `cm.pixel.update` |
| `POST /custom-pixels/:id/connect`, `/disconnect` | `cm.pixel.connect`, `cm.pixel.disconnect` |
| `DELETE /custom-pixels/:id` | `cm.pixel.delete` |

All five actions carry the `ownerOnly` flag (`src/governance/actions.ts`). An owner acts directly. A staff person and an app are refused. An agent key may ask, and its request runs only after a person who is an owner of the shop approved it. Anyone who may decide may reject it.

- **Standalone mode.** The policy holds an agent's request for a person whatever level the shop sets, and only an owner may approve it.
- **Base mode.** Base decides. Commerce asks Base to hold an agent's request for a person (`requireApproval`). If Base would let it run without one (its level for the action is 2 or 3), Commerce refuses the request with `approval_hold_unavailable` and stores nothing. An owner approves through this engine's `/approvals/:id/approve`, or in Base's own screen. Base must then name the approver by the owner's key id in Commerce.
- **At every run, in both modes** (`requireOwnerApproval` in `src/governance/run.ts`), the request must come from an owner, or from an agent key with an approver whose key is an owner's of this shop now (not revoked or expired). Approval by policy, by a staff person, by an app, or by an approver that is not such a key fails the request with `owner_approval_required`. Nothing runs, and in base mode Base is told the request failed. The executor checks again that the requester is an owner or an agent key. A shop has at most 20 pixels. Each change is one version and one `shop/update` event that names the pixel and never holds its code.

## App pixel settings

Install a single custom pixel extension from the app source before calling `webPixelCreate`. The app supplies `webPixel.settings` as a JSON object or a JSON string encoding an object. Use at most 16 KiB and twelve levels. The extension reads the object as `settings` inside the checkout sandbox. Use public values only. Anyone loading the frame can read them.

```js
analytics.subscribe("checkout_completed", event => {
  console.log(settings.accountID, event.name);
});
```

The app needs `read_pixels` to query its binding, `write_pixels` to delete it and both `write_pixels` and `read_customer_events` to create or replace its settings. Creation leaves the connection decision with the merchant. Removing the customer event grant stops delivery for a configured extension. Deleting the binding disconnects the extension and retires the binding ID. If an upgrade adds another extension, the existing binding remains available. Creating a new binding with multiple candidate extensions fails.

Archway validates the JSON object and its size. It does not interpret Shopify TOML settings definitions. The extension uses the checkout iframe and its existing privacy rules.

## Runbook

- **Add a pixel.** As an owner, Settings > Customer events > Add custom pixel. Paste the code, list every domain it loads from or sends to, and choose the consent it needs. Save, then Connect.
- **A pixel does nothing.** Open the checkout with the browser console. A request refused by the policy names the domain; add it to the pixel's domains. A pixel that waits for consent loads after the shopper's consent banner says yes.
- **Stop a pixel now.** Disconnect it, or delete it. The next page load does not frame it; the sandbox page answers 404.
- **An agent asked to change a pixel.** The request is in Approvals. Only an owner can approve it.

## Known limits

- A frame can navigate itself to another address. The checkout page's `frame-src` (its own origin and Stripe's frame hosts) blocks that load in Chromium and WebKit, as the browser test shows. The thank-you page has no Stripe hosts, so only its own origin. The page also removes a frame that loads a second time.
- The sandbox cannot stop every side channel: WebRTC, and DNS lookups a browser makes for a listed host, are not governed by `connect-src` in every browser.
- In the opaque origin GTM has no cookies, so a GA4 client id does not persist across pages through GTM's own cookie. GTM tags that need custom HTML or custom JavaScript variables need `unsafe-inline` or `unsafe-eval`, which stay off, so those tags do not run.
- WebKit lets a `<link rel="preload" as="fetch">` in the sandbox request an unlisted host (the gate's browser run saw it in WebKit, not in Chromium). Nothing of the page is in that request: the sandbox has no access to the page, its cookies or its storage. It is a way out for what the pixel already holds.
- Not built: `checkout.transactions` and `checkout.localization` in the event payload, and the strict Web Worker runtime for app pixels (spec v1.1).
