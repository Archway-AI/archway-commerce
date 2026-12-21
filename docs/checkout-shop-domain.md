# Checkout on the shop's own domain

Shopify serves checkout on the shop's domain (`https://shop.example/checkouts/cn/<token>`). Archway does the same. The engine still answers on its own host. The shop's storefront proxies a short list of paths to it, so the shopper never leaves the shop's domain and cookies stay first-party.

## Settings (per shop, `urls.*`)

| Setting | Env | Meaning |
| --- | --- | --- |
| `urls.checkoutUrl` | `ARCHWAY_CHECKOUT_URL` | The origin shoppers see for checkout. Wins when set. |
| `urls.storefrontUrl` | `ARCHWAY_STOREFRONT_URL` | The shop's own site. The checkout origin when `checkoutUrl` is not set. |
| `urls.cartUrl` | `ARCHWAY_CART_URL` | Where the checkout page's Return to cart goes, and its stale-session recovery link. https only, no credentials. Unset or unusable: `<storefrontUrl>/cart`. |
| `urls.publicUrl` | `ARCHWAY_PUBLIC_URL` | The engine's address. The checkout origin only for a shop with neither of the above (local development, a shop with no storefront). |

One function, `checkoutOrigin` in `src/checkout/origin.ts`, makes the choice. These all use it: the Storefront API's `cart.checkoutUrl`, the UCP cart's `continue_url`, the `/cart/<variant>:<qty>` permalink and `/checkout?token=&key=` redirects, Stripe's `return_url` and `success_url`, and the redirect for a cart whose checkout is already paid.

**Upgrade note.** A shop with a storefront URL now gets checkout links on the storefront. Until the storefront proxies the paths below, set `ARCHWAY_CHECKOUT_URL` to the engine's address to keep the old behaviour. `/checkout/<token>` still works on the engine host, so links already sent keep working.

## What the storefront proxies

The list is `PROXIED_PATHS` in `src/checkout/shop-domain.ts`. A test fails when the engine gains a checkout route that is neither in it nor in `ENGINE_HOST_ONLY`.

| Path on the shop's domain | Sent to the engine as the same path |
| --- | --- |
| `/checkouts/:path*` | checkout page (`/checkouts/cn/<token>?key=`), and each custom pixel's sandbox page (`/checkouts/pixels/<org>/<pixel>`, [custom-pixels.md](custom-pixels.md)) |
| `/checkout-assets/:file` | the checkout script and stylesheet |
| `/orders/thanks` | Stripe's return address, thank-you page |
| `/orders/status` | the thank-you page's status poll |
| `/.well-known/apple-developer-merchantid-domain-association` | Apple Pay's domain file |
| `/webhooks/stripe/:path*` | optional: Stripe webhook on the shop's domain |

For a Next.js storefront (`archway-shop`, in its `next.config.ts`; `ARCHWAY_API_URL` is the engine's origin):

```ts
async rewrites() {
  const api = process.env.ARCHWAY_API_URL!;
  return [
    { source: "/checkouts/:path*", destination: `${api}/checkouts/:path*` },
    { source: "/checkout-assets/:file", destination: `${api}/checkout-assets/:file` },
    { source: "/orders/thanks", destination: `${api}/orders/thanks` },
    { source: "/orders/status", destination: `${api}/orders/status` },
    { source: "/.well-known/apple-developer-merchantid-domain-association", destination: `${api}/.well-known/apple-developer-merchantid-domain-association` },
    { source: "/webhooks/stripe/:path*", destination: `${api}/webhooks/stripe/:path*` },
  ];
},
```

Use `beforeFiles` rewrites if the storefront has a catch-all route. The storefront must not add its own `Content-Security-Policy` to these responses: the engine sets a strict one on the checkout page (`'self'` for scripts and fetches, Stripe's documented hosts for frames).

## What shoppers see after returning from Stripe

An open Stripe session can still accept payment, even after the shopper leaves bank authentication. The return page used to say "Payment was not completed" immediately. A payment can finish while Stripe's reply or the webhook is in transit.

While the session is open, `/orders/thanks` now returns HTTP 200 and waits for confirmation. **Return to cart** uses the shop's `urls.cartUrl` or the storefront's `/cart`. The page polls `/orders/status` for about a minute. The status stays `unknown` while confirmation is missing. If the page times out, it asks the shopper to reload. Both routes send `Cache-Control: no-store`.

Once the order is ready, the page shows the receipt. Only a session that expired unpaid or a payment that failed before capture gets `not_completed` and the message that the shopper was not charged. The server checks for an order again before it reports an unpaid session.

## Apple Pay on the shop's domain

Register the shop's domain as a payment method domain in Stripe (Settings, Payment methods, Apple Pay). The file is served from the shop's `checkout.applePayDomainAssociation` setting. Behind the proxy the engine sees its own `Host`, so for this one file only it takes the shop from `X-Forwarded-Host` when that names a verified shop domain (`cm.shop.domain_set`). A shop domain that is not verified names no shop. **Not verified against a real Vercel or Next.js proxy:** the tests set the header themselves. Check what the platform forwards before relying on it, and see `src/shop/resolution.test.ts`.

## Custom domains

A verified domain (`cm.shop.domain_set`) that carries a cart's link opens only that shop's carts: a cart of another shop answers 404 on it.

## Cart and product page wallets

Use a verified engine hostname for the shop. The browser must run on the shop's configured storefront origin. Import the public module in the browser and use the provider SDK to render eligible buttons.

```js
import { createExpressClient } from "https://checkout.example/checkout-assets/express-embed.js";

const client = createExpressClient({
  origin: "https://checkout.example",
  item: { variantId: "gid://shopify/ProductVariant/123", quantity: 1 },
});
const config = await client.loadConfig();
```

For a cart drawer, replace `item` with `cartToken` containing the full Storefront cart ID including its key. Keep this ID, session credentials and checkout URLs out of analytics and logs. The merchant controls these buttons with `checkout.expressButtonsEnabled` and `checkout.expressWallets`. Show a wallet only if `config.enabled`, `config.wallets` and the SDK's device check all allow it.

Call `client.quote({ countryCode, provinceCode, city, postalCode }, shippingRateId)` on address and shipping changes. Omit the rate on the first call. Amounts are integer strings in minor units. Use `totalMinor` directly, since it already accounts for gift cards, inclusive tax and import charges. Handle `UNSHIPPABLE_ADDRESS` by asking for a new address or rate. Refresh the cart for `INVALID_CART` or `OUT_OF_STOCK`.

Call `client.startSession({ wallet, email, shippingAddress, shippingRateId })` once the buyer chooses to pay. Supply the full address including `address1` for delivery. Recheck the session currency and total against the wallet sheet before confirmation. Use the returned provider credentials for inline confirmation, or navigate to `checkoutUrl`. Keep the regular checkout link available when the SDK or the selected payment route cannot complete the purchase.
