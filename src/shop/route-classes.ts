// How each route of the server learns its shop. src/shop/routes.test.ts reads this table and the server's real routes and fails when:
//   - a route is in no row (a new route must say how it finds its shop),
//   - a route in a `via` row does not resolve through that function of src/shop/resolve.ts, or resolves another way, or
//   - a route in a `capability` or `shopless` row resolves a shop through resolve.ts at all.
// A row matches "METHOD /path" (the path as the route is declared, parameters as :name). Exactly one row must match each route.
import type { Via } from "./resolve.ts";

export type RouteClass =
  | { via: Via }
  /** The shop is the one the addressed object belongs to: an unguessable link, a signed link or a sealed sign-in step names the object, and the object names the shop. */
  | { capability: string }
  /** The runtime binds the route to a verified request host. */
  | { host: string }
  /** No shop work, with the reason. */
  | { shopless: string };

const orgAdminRoute = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/admin\/v1\/orgs\/:orgId(\/.*)?$/;

export const ROUTE_CLASSES: readonly (readonly [RegExp, RouteClass])[] = [
  // Credentials that name a shop.
  [/^POST \/api\/:version\/graphql\.json$/, { via: "storefrontToken" }],
  [/^POST \/api\/consent$/, { via: "deploymentShop" }],
  [/^GET \/api\/privacy-settings$/, { via: "storefrontToken" }],
  [/^POST \/api\/collect$/, { via: "storefrontToken" }],
  [/^POST \/storefront\/v1\/back-in-stock$/, { via: "storefrontToken" }],
  [/^GET \/feeds\/:platform\/:file$/, { via: "storefrontToken" }],
  [/^(GET|POST) \/api\/acp\/(checkout_sessions(\/:id(\/(complete|cancel))?)?|agentic_commerce\/delegate_payment)$/, { via: "storefrontToken" }],
  [/^POST \/:shopId\{\[0-9\]\{1,18\}\}\/account\/customer\/api\/:version\/graphql$/, { via: "customerSession" }],
  [/^GET \/:shopId\{\[0-9\]\{1,18\}\}\/account\/customer\/api\/returns\/orders\/:orderNumber$/, { via: "customerSession" }],
  [/^POST \/:shopId\{\[0-9\]\{1,18\}\}\/account\/customer\/api\/returns$/, { via: "customerSession" }],
  [/^(GET) \/authentication\/:shopId\{\[0-9\]\{1,18\}\}\/oauth\/authorize$/, { via: "oauthClient" }],
  [/^POST \/authentication\/:shopId\{\[0-9\]\{1,18\}\}\/oauth\/token$/, { via: "oauthClient" }],
  [/^GET \/authentication\/:shopId\{\[0-9\]\{1,18\}\}\/logout$/, { via: "oauthClient" }],
  [/^POST \/authentication\/:shopId\{\[0-9\]\{1,18\}\}\/oauth\/revoke$/, { via: "oauthClient" }],
  // The Customer Accounts MCP server: the access token names the customer and so the shop, as for the GraphQL API above.
  [/^POST \/customer\/api\/mcp$/, { via: "customerSession" }],
  // Discovery documents agents read before they have a token: the verified host (or the deployment's only shop) names the shop.
  [/^GET \/\.well-known\/(customer-account-api|openid-configuration|oauth-protected-resource|oauth-protected-resource\/customer\/api\/mcp|oauth-authorization-server\/authentication\/:shopId\{\[0-9\]\{1,18\}\})$/, { via: "deploymentShop" }],
  [orgAdminRoute, { via: "staffKey" }],
  [/^GET \/admin\/v1\/me$/, { via: "staffKey" }],
  [/^POST \/admin\/api\/:version\/graphql\.json$/, { via: "staffKey" }],
  [/^GET \/admin\/api\/:version\/shop\.json$/, { via: "staffKey" }],
  // The REST webhook routes authenticate as the GraphQL endpoint does (webhooks-rest.ts calls its authenticate).
  [/^(GET|POST) \/admin\/api\/:version\/webhooks\.json$/, { via: "staffKey" }],
  [/^GET \/admin\/api\/:version\/webhooks\/count\.json$/, { via: "staffKey" }],
  [/^(GET|PUT|DELETE) \/admin\/api\/:version\/webhooks\/:id$/, { via: "staffKey" }],
  // An app's client id names its shop (the install and the token request); its access token names it afterwards.
  [/^(GET|POST) \/admin\/oauth\/authorize$/, { via: "appClient" }],
  [/^POST \/admin\/oauth\/access_token$/, { via: "appClient" }],
  [/^GET \/admin\/oauth\/access_scopes\.json$/, { via: "appToken" }],
  [/^DELETE \/admin\/api_permissions\/current\.json$/, { via: "appToken" }],
  [/^GET \/admin\/orders(\/:idOrNumber)?$/, { via: "adminPage" }],
  [/^POST \/webhooks\/paypal\/partner(?:\/(?:test|live))?$/, { shopless: "PayPal verifies partner signatures before resolving the seller" }],
  [/^POST \/webhooks\/paypal\/:orgId$/, { via: "stripeWebhook" }],
  [/^POST \/webhooks\/payments\/:provider\/:orgId$/, { via: "stripeWebhook" }],
  [/^POST \/webhooks\/fraud\/:provider\/:orgId$/, { via: "stripeWebhook" }],
  [/^POST \/webhooks\/email\/(?:resend|ses)\/:orgId$/, { via: "stripeWebhook" }],
  [/^POST \/webhooks\/shipping\/platform\/:provider$/, { shopless: "Archway Shipping verifies the platform signature before resolving the managed account" }],
  [/^POST \/webhooks\/shipping\/:provider\/:orgId$/, { via: "shippingWebhook" }],
  [/^POST \/webhooks\/stripe\/connect(?:\/(?:test|live))?$/, { shopless: "Stripe Connect verifies the platform signature before resolving the connected account" }],
  [/^POST \/webhooks\/stripe(?:\/:orgId)?$/, { via: "stripeWebhook" }],
  [/^GET \/cart\/:spec$/, { via: "deploymentShop" }],
  // UCP's /buy/<variant>:<qty> permalink and a named checkout link /buy/<slug>: public, so the deployment's shop (as for a cart permalink).
  [/^GET \/buy\/:spec$/, { via: "deploymentShop" }],
  // The storefront's sitemap: public, so the deployment's shop (as for a cart permalink).
  [/^GET \/sitemap\.xml$/, { via: "deploymentShop" }],
  [/^GET \/:sitemapFile\{sitemap_\[a-z\]\+_\[0-9\]\+\\\.xml\}$/, { via: "deploymentShop" }],
  [/^POST \/\.well-known\/shopify\/fec\/produce$/, { via: "deploymentShop" }],
  // An agent's storefront token names its shop; without one, its verified request host.
  [/^POST \/api\/ucp\/mcp$/, { via: "deploymentShop" }],
  [/^GET \/account\/returns$/, { via: "deploymentShop" }],
  [/^POST \/account\/returns\/(lookup|api\/lookup)$/, { via: "deploymentShop" }],
  // The hosted account portal (src/customer/account-portal.ts): `?orgId=`, the verified host, else the shop in the portal's session cookie.
  [/^GET \/account(\/(login|addresses|profile|store-credit|subscriptions|orders\/:number\{\[0-9\]\{1,9\}\}))?$/, { via: "deploymentShop" }],
  [/^POST \/account\/(logout|addresses|profile|orders\/:number\{\[0-9\]\{1,9\}\}\/reorder)$/, { via: "deploymentShop" }],
  [/^POST \/account\/addresses\/:id\{\[0-9\]\{1,18\}\}\/:action\{update\|delete\|default\}$/, { via: "deploymentShop" }],
  [/^POST \/account\/subscriptions\/:id\{\[0-9\]\{1,18\}\}\/:action\{pause\|resume\|skip\}$/, { via: "deploymentShop" }],

  // The object names the shop.
  [/^GET \/content\/preview\/:orgId$/, { capability: "an unexpired preview token names one document in the shop in the URL" }],
  [/^GET \/checkout\/:token$/, { capability: "the cart's token and key name the cart, which names the shop" }],
  [/^GET \/checkouts\/cn\/:token$/, { capability: "the cart's token and key name the cart, which names the shop" }],
  [/^POST \/checkout\/:token\/complete$/, { capability: "the cart token and secret key select the shop before confirming a zero-due order" }],
  [/^POST \/checkouts\/cn\/:token\/complete$/, { capability: "the cart token and secret key select the shop before confirming a zero-due order" }],
  [/^GET \/checkouts\/cn\/:token\/3ds$/, { shopless: "the challenge host verifies the signed 3DS2 document context without a shop lookup" }],
  [/^POST \/checkouts\/cn\/:token\/3ds-start$/, { capability: "the cart token and key select the shop and the open Braintree session binds the 3DS2 challenge" }],
  [/^POST \/checkouts\/cn\/:token$/, { shopless: "the marketing box: the handler finds the open checkout by the cart's token and the Stripe session id and touches nothing else" }],
  [/^POST \/checkouts\/cn\/:token\/discount$/, { shopless: "the discount code box: the handler finds the cart by its token and secret key, with the page's own open-checkout session id, and changes only that cart's codes" }],
  [/^POST \/checkouts\/cn\/:token\/store-credit$/, { shopless: "the store credit toggle: the handler finds the cart by its token and secret key, with the page's own open-checkout session id, and toggles store credit only for a verified signed-in customer" }],
  [/^POST \/checkouts\/cn\/:token\/tip$/, { capability: "the cart token and secret key select the shop before repricing" }],
  [/^POST \/checkouts\/cn\/:token\/confirm$/, { capability: "the cart token and secret key select the shop, then the open session binds the grant or payment" }],
  [/^POST \/checkouts\/cn\/:token\/grant$/, { capability: "the payment client grant: the body's cart key (or an Adyen checkout's random handle) names the cart, which names the shop; the handler then finds the cart by its token and secret key (or, for an Adyen checkout, by its token and the checkout's random handle), with the page's own open-checkout session id, and answers only that checkout's short-lived client credential" }],
  [/^POST \/checkouts\/cn\/:token\/adyen-confirm$/, { capability: "the Adyen redirect return: the body's checkout handle (or cart key) names the checkout, which names the shop; the handler then finds the cart by its token and the checkout's random handle (or the cart's secret key), with the page's own open Adyen session id, on the serving shop, and hands only that session's return to Adyen" }],
  [/^POST \/checkouts\/blocks$/, { capability: "the checkout session selects the shop and the signed block action binds the operation to it" }],
  [/^GET \/orders\/thanks$/, { capability: "the Stripe session id (or, for an Adyen checkout, checkout_handle) names the checkout, which names the shop" }],
  [/^POST \/checkouts\/collect$/, { capability: "the checkout session selects the shop whose consent settings and signed placements apply to the beacon" }],
  [/^GET \/orders\/status$/, { capability: "the Stripe session id (or, for an Adyen checkout, checkout_handle) names the order, which names the shop" }],
  [/^GET \/orders\/status\/:orgId\/:legacyId\{\[0-9\]\{1,18\}\}$/, { capability: "a link signed over the org and the order; the signature is checked before anything is read" }],
  [/^GET \/orders\/status\/:orgId\/:legacyId\{\[0-9\]\{1,18\}\}\/receipt$/, { capability: "a link signed over the org and the order; the signature is checked before anything is read" }],
  [/^(GET|POST) \/orders\/status\/:orgId\/:legacyId\{\[0-9\]\{1,18\}\}\/return$/, { capability: "a link signed over the org and the order; the signature is checked before anything is read" }],
  [/^POST \/account\/returns\/(submit|api\/request)$/, { capability: "a sealed return-portal token issued after verifying order number and email" }],
  [/^(GET \/account\/login\/restart|POST \/account\/login\/(email|code))$/, { capability: "the sealed sign-in state made at /account/login carries the org; the seal is checked before anything is read" }],
  [/^(POST|GET) \/authentication\/:shopId\{\[0-9\]\{1,18\}\}\/login\/(email|code|restart)$/, { capability: "the sealed sign-in state made at /oauth/authorize carries the org" }],
  [/^GET \/checkouts\/pixels\/:orgId\/:pixelId$/, { capability: "a custom pixel's sandbox page: the path names the shop and one connected pixel, whose code every shopper's browser is sent" }],
  [/^GET \/media\/:orgId\/:filename$/, { capability: "public uploaded media addressed by its org-scoped generated filename in MediaStoragePort" }],
  [/^POST \/bulk-operations\/:orgId\/uploads\/:uploadId$/, { capability: "a signed staged-upload link naming the org and the upload; the handler verifies the HMAC signature and expiry before reading anything" }],
  [/^GET \/bulk-operations\/:orgId\/:opId\/result\.jsonl$/, { capability: "a signed bulk operation result link naming the org and the operation; the handler verifies the HMAC signature and expiry before reading anything" }],
  [/^GET \/downloads\/:orgId\/:grantId$/, { capability: "a signed digital-download link naming the org and grant; the handler verifies the HMAC signature before reading anything" }],
  [/^GET \/backups\/:orgId\/:snapshotId$/, { capability: "a signed, expiring store-backup link naming the org and snapshot; the handler verifies the HMAC signature (over the snapshot's token digest) and the expiry before reading anything" }],

  [/^POST \/admin\/v1\/session\/console-exchange$/, { shopless: "the deployment verifies a Console token and binds the exchange to its configured shop" }],
  // No shop work.
  [/^(GET|POST) \/admin\/v1\/platform\/shops(?:\/:orgId\/(?:disable|domains))?$/, { shopless: "the platform credential manages shop lifecycle" }],
  [/^GET \/admin\/v1\/platform\/usage$/, { shopless: "the platform credential reads aggregate usage across shops" }],
  // GR-19: the platform's own app catalogue, and installing one of its apps on a shop the path names (the transaction is bound to that shop).
  [/^(GET|POST|PATCH) \/admin\/v1\/platform\/apps(?:\/:handle(?:\/(?:rotate-secret|disable))?)?$/, { shopless: "the platform credential manages the platform app catalogue" }],
  [/^POST \/admin\/v1\/platform\/shops\/:orgId\/apps\/:handle\/(?:install|uninstall)$/, { shopless: "the platform credential installs its apps on the shop the path names" }],
  [/^DELETE \/admin\/v1\/platform\/shops\/:orgId\/domains\/:host$/, { shopless: "the platform credential removes a custom domain from the named shop" }],
  // C2.4C: the named shop's Console store binding (db/0849) and data encryption keys (db/0850); each transaction is bound to that shop.
  [/^(GET|POST|DELETE) \/admin\/v1\/platform\/shops\/:orgId\/console-binding$/, { shopless: "the platform credential binds a Console store to the named shop" }],
  [/^POST \/admin\/v1\/platform\/shops\/:orgId\/keys\/(?:rotate|destroy)$/, { shopless: "the platform credential rotates or destroys the named shop's data encryption keys" }],
  [/^GET \/internal\/tls\/ask$/, { shopless: "the TLS proxy checks a hostname across the deployment" }],
  [/^GET \/media\/demo\/:folder\/:slug$/, { shopless: "deterministic built-in SVG demo placeholders require no shop or database access" }],
  [/^GET \/$/, { shopless: "engine discovery index without tenant data" }],
  [/^GET \/health$/, { shopless: "liveness of this process" }],
  [/^GET \/ready$/, { shopless: "database readiness probe without tenant data" }],
  [/^GET \/playground$/, { shopless: "development GraphQL explorer without tenant data" }],
  [/^GET \/internal\/ops\/health$/, { shopless: "operator counts across the deployment, behind the cron secret" }],
  [/^(GET|POST) \/internal\/(cron\/sync-tracking|cron\/replay-stripe-events|cron\/sweep-checkouts|cron\/sweep-tax|cron\/reconcile-stripe|cron\/publish-scheduled|cron\/store-backups|cron\/deliver-modules|cron\/bulk-operations|email\/deliver|outbox\/deliver|webhooks\/deliver|serverevents\/dispatch|abandoned\/queue|markets\/refresh-rates)$/, { shopless: "scheduler jobs behind the cron secret; each walks every shop's rows" }],
  [/^(GET|POST) \/internal\/governance\/deliver-outcomes$/, { shopless: "delivers Base outcomes across the deployment behind the cron secret" }],
  [/^GET \/checkout-assets\/fake-stripe\.js$/, { shopless: "the load test payment script, disabled outside simulator mode" }],
  [/^POST \/checkout-assets\/fake-stripe-(confirm|update)$/, { shopless: "simulator sessions only, no shop data access" }],
  [/^GET \/checkout-assets\/:file\{[^}]*\}$/, { shopless: "static scripts and styles, the same for every shop" }],
  [/^GET \/\.well-known\/apple-developer-merchantid-domain-association$/, { host: "the runtime binds the Apple Pay file to the verified request host" }],
  [/^POST \/admin\/sign-(in|out)$/, { shopless: "signs the browser in with a staff key; the orders page checks the resulting cookie" }],
  [/^GET \/authentication\/:shopId\{\[0-9\]\{1,18\}\}\/\.well-known\/(jwks\.json|openid-configuration)$/, { host: "the runtime selects the signing key from the verified request host" }],
  [/^(POST|PUT|PATCH|DELETE) \/cart\/:spec$/, { shopless: "answers 405 or 404 without touching a shop" }],
  [/^(POST|PUT|PATCH|DELETE) \/buy\/:spec$/, { shopless: "answers 405 or 404 without touching a shop" }],
  [/^GET \/\.well-known\/acp\.json$/, { host: "the ACP discovery document names the shop's own endpoints and whether it takes delegated payment" }],
  [/^GET \/\.well-known\/ucp$/, { host: "the business profile advertises the shop endpoint" }],
  [/^GET \/api\/ucp\/mcp$/, { shopless: "answers 405: the endpoint takes POST" }],
  [/^GET \/customer\/api\/mcp$/, { shopless: "answers 405: the endpoint takes POST" }],
  [/^GET \/checkout$/, { host: "redirects to the checkout or storefront URL of the shop" }],
  [/^GET \/checkout\/express\/config$/, { host: "the verified host selects the shop's wallet configuration" }],
  [/^POST \/checkout\/express\/(quote|session)$/, { host: "the verified host selects the shop for a cart or single variant" }],
  [/^(POST|PUT|PATCH|DELETE) \/checkout$/, { shopless: "answers 405" }],
];

/** The one row that matches a route, or undefined when none or several do. */
export function classOf(method: string, path: string): RouteClass | undefined {
  const hits = ROUTE_CLASSES.filter(([pattern]) => pattern.test(`${method} ${path}`));
  return hits.length === 1 ? hits[0][1] : undefined;
}
