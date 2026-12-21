// The checkout pages' own scripts and stylesheet, read once at start-up from ./assets, and the content-hashed names the pages use for the two
// that every checkout page loads. A hashed name is cached for good (routes.ts): new bytes get a new name, so a release never serves a stale
// stylesheet. checkout.js's name covers the modules it imports, which keep their plain names and short cache, and the provider adapters it may
// load (providers/*.js), which also have hashed names of their own: the page names its adapter's (PROVIDER_ADAPTERS), so a browser fetches
// immutable bytes that match the checkout.js it runs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PaymentProviderId } from "../payments/port.ts";

const read = (file: string) => readFileSync(new URL(`./assets/${file}`, import.meta.url), "utf8");
const JS = "text/javascript; charset=utf-8";

const hostedCard = read("hosted-card.js");
const hostedName = hashedName("hosted-card.js", [hostedCard]);
const readAdapterWithHashedImport = (file: string) => read(file).replace("../hosted-card.js", `../${hostedName}`);

export const ASSETS = {
  "checkout.js": { type: JS, body: read("checkout.js") },
  "tip.js": { type: JS, body: read("tip.js") },
  "express-embed.js": { type: JS, body: read("express-embed.js") },
  "fields.js": { type: JS, body: read("fields.js") },
  "analytics.js": { type: JS, body: read("analytics.js") },
  "thanks.js": { type: JS, body: read("thanks.js") },
  "pending.js": { type: JS, body: read("pending.js") },
  "order-status.js": { type: JS, body: read("order-status.js") },
  // The custom pixel host: its own module, loaded before checkout.js and thanks.js only on a page that has pixels.
  "pixels.js": { type: JS, body: read("pixels.js") },
  "tip.css": { type: "text/css; charset=utf-8", body: read("tip.css") },
  "checkout.css": { type: "text/css; charset=utf-8", body: read("checkout.css") },
  // The adapters checkout.js loads lazily from its closed registry (assets/checkout.js ADAPTERS).
  "providers/braintree-3ds.js": { type: JS, body: read("providers/braintree-3ds.js") },
  "providers/braintree.js": { type: JS, body: read("providers/braintree.js") },
  "providers/stripe.js": { type: JS, body: read("providers/stripe.js") },
  "hosted-card.js": { type: JS, body: hostedCard },
  "providers/paypal.js": { type: JS, body: readAdapterWithHashedImport("providers/paypal.js") },
  "providers/nmi.js": { type: JS, body: readAdapterWithHashedImport("providers/nmi.js") },
  "providers/authorizenet.js": { type: JS, body: readAdapterWithHashedImport("providers/authorizenet.js") },
  "providers/adyen.js": { type: JS, body: read("providers/adyen.js") },
} as const;
export type AssetName = keyof typeof ASSETS;

const CHECKOUT_IMPORTS = ["analytics.js", "order-status.js", "fields.js"] as const satisfies readonly AssetName[];

/**
 * The files whose bytes a hashed name covers: the file itself, then what it imports (checkout.js's import lines) and the adapters it may load.
 * Dependencies are hashed into the core: an edit to providers/stripe.js is a new checkout.<hash>.js as well as a new providers/stripe.<hash>.js.
 */
const COVERS = {
  "checkout.js": ["checkout.js", ...CHECKOUT_IMPORTS, "providers/stripe.js", "providers/braintree.js", "providers/adyen.js", "providers/nmi.js", "providers/authorizenet.js", "providers/paypal.js", "hosted-card.js"],
  "checkout.css": ["checkout.css"],
  "tip.css": ["tip.css"],
  "tip.js": ["tip.js"],
  "express-embed.js": ["express-embed.js"],
  "hosted-card.js": ["hosted-card.js"],
  "providers/braintree-3ds.js": ["providers/braintree-3ds.js"],
  "providers/braintree.js": ["providers/braintree.js"],
  "providers/stripe.js": ["providers/stripe.js"],
  "providers/adyen.js": ["providers/adyen.js"],
  "providers/paypal.js": ["providers/paypal.js", "hosted-card.js"],
  "providers/nmi.js": ["providers/nmi.js", "hosted-card.js"],
  "providers/authorizenet.js": ["providers/authorizenet.js", "hosted-card.js"],
} as const satisfies Record<string, readonly AssetName[]>;
export type HashedAsset = keyof typeof COVERS;
export const HASHED: readonly HashedAsset[] = Object.keys(COVERS) as HashedAsset[];

/** `checkout.css` and its bytes → `checkout.<12 hex>.css`. Each part is length-prefixed, so different splits of the same bytes differ. */
export function hashedName(name: string, parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${Buffer.byteLength(part)}:`).update(part);
  return name.replace(/\.(js|css)$/, `.${hash.digest("hex").slice(0, 12)}.$1`);
}

const NAMES = Object.fromEntries(HASHED.map((name) => [name, hashedName(name, COVERS[name].map((file) => ASSETS[file].body))])) as Record<HashedAsset, string>;

export const ASSET_PATH = "/checkout-assets";

// Use the same URL shape as the generic entry. An older server receiving this
// hash during a rolling release can still serve checkout.js with a short cache.
const stripeBody = read("checkout-stripe.js");
export const STRIPE_ENTRY = { type: JS, body: stripeBody, file: hashedName("checkout.js", [stripeBody]) };

// Let the browser fetch local imports alongside checkout.js. Stripe.js still waits for the module's listeners and deadline.
export const CHECKOUT_MODULE_LINKS = CHECKOUT_IMPORTS.map((file) => `<${ASSET_PATH}/${file}>; rel=modulepreload`).join(", ");

/** The runtime inside each pixel's sandbox page (src/pixels/custom.ts pixelFrame): inlined there with its hash, never served as a file. */
export const PIXEL_RUNTIME = read("pixel-runtime.js");

/** The URL a page names for one of the hashed assets. */
export const assetUrl = (name: HashedAsset) => `${ASSET_PATH}/${NAMES[name]}`;

/** Is `file` this release's hashed name for `name`? */
export const isCurrentHash = (name: HashedAsset, file: string) => Object.hasOwn(NAMES, name) && NAMES[name] === file;

/** The one server-side provider enum (src/payments/port.ts) the page, its policy and its adapter share. */
export type { PaymentProviderId };

/**
 * The closed adapter registry, generated from ASSETS and COVERS: the one module a provider's checkout page loads, by its hashed name. A provider
 * without a shipped adapter has none, and a page for it cannot be served. Never a URL from settings.
 */
export const PROVIDER_ADAPTERS: Readonly<Record<PaymentProviderId, HashedAsset>> = { stripe: "providers/stripe.js", braintree: "providers/braintree.js", adyen: "providers/adyen.js",
  nmi: "providers/nmi.js", authorizenet: "providers/authorizenet.js", paypal: "providers/paypal.js" };

/** The hashed URL of `provider`'s adapter, or null when this release ships none. */
export function providerAdapterUrl(provider: PaymentProviderId): string | null {
  const asset = Object.hasOwn(PROVIDER_ADAPTERS, provider) ? PROVIDER_ADAPTERS[provider] : undefined;
  return asset ? assetUrl(asset) : null;
}
