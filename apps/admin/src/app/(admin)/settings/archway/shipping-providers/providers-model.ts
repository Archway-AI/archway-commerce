// Pure logic for Settings > Archway Commerce > Shipping providers: the settings and sealed secret flags it reads from GET /settings-pages/shipping-providers, the
// checks it makes before a save (the engine's own rules, src/shop/settings.ts ignoredReason), the bodies it sends, and the inbound webhook addresses
// it shows. No React, fetch or next/* here, so a test can run all of it. A secret's value only ever passes through `secretSubmission`, never a view.

export const TRACKING_PROVIDERS = ["none", "shipengine", "easypost", "archway_shipping"] as const;
export type TrackingProvider = (typeof TRACKING_PROVIDERS)[number];
export const TRACKING_LABELS: Record<TrackingProvider, string> = { none: "None", shipengine: "ShipEngine", easypost: "EasyPost", archway_shipping: "Archway Shipping" };

/** The choices of the tracking menu. Archway Shipping is turned on in Settings > Shipping and delivery, so it is listed only while the shop uses it. */
export const trackingOptions = (current: TrackingProvider) =>
  TRACKING_PROVIDERS.filter((value) => value !== "archway_shipping" || current === value).map((value) => ({ value, label: TRACKING_LABELS[value] }));

export type WebhookProvider = "shipengine" | "easypost" | "shipbob" | "shipstation";

export type SecretSpec = { name: string; label: string; help?: string };

/** The sealed shipping secrets, by provider, with the engine's names (src/shop/settings.ts SHIPPING_SECRETS). */
export const SECRETS = {
  shipengine: [
    { name: "shipping.shipengineApiKey", label: "API key" },
    { name: "shipping.shipengineWebhookSecret", label: "Webhook signing secret", help: "The HMAC key your relay signs ShipEngine's verified body with, sent in x-archway-shipping-signature." },
  ],
  easypost: [
    { name: "shipping.easypostApiKey", label: "API key" },
    { name: "shipping.easypostWebhookSecret", label: "Webhook signing secret" },
  ],
  shipbob: [
    { name: "shipping.shipbobToken", label: "API token" },
    { name: "shipping.shipbobWebhookSecret", label: "Webhook signing secret", help: "Each ShipBob delivery is checked against this secret." },
  ],
  shipstation: [
    { name: "shipping.shipstationApiKey", label: "API key" },
    { name: "shipping.shipstationApiSecret", label: "API secret" },
    { name: "shipping.shipstationWebhookToken", label: "Callback token", help: "The ?token= on ShipStation's native SHIP_NOTIFY webhook URL." },
    { name: "shipping.shipstationWebhookSecret", label: "Relay signing secret", help: "Only when a signing relay sits in front and sends x-archway-shipping-signature." },
  ],
} as const satisfies Record<WebhookProvider, readonly SecretSpec[]>;

export const SECRET_NAMES: ReadonlySet<string> = new Set(Object.values(SECRETS).flatMap((list) => list.map((s) => s.name)));

/** The part of GET /settings-pages/shipping-providers this page reads (src/shop/settings-pages.ts readSettingsPage). Secrets are presence flags only. */
export type ProvidersPageResponse = {
  settings: Record<string, string | null | undefined>;
  secrets: Record<string, boolean>;
  ignored?: Record<string, string> | undefined;
};

export type ProvidersView = {
  /** Null when the session names no org: no webhook address can be built. */
  orgId: string | null;
  trackingProvider: TrackingProvider;
  rateProvider?: TrackingProvider;
  shipbobChannelId: string;
  shipbobShippingMethod: string;
  /** Presence only: true when a sealed value is stored. Never the value. */
  secrets: Record<string, boolean>;
  /** Stored names the engine does not use, and why (an unreadable secret, an invalid value). */
  ignored: Record<string, string>;
  /** The engine's public origin for inbound webhooks, or null when it is not set. */
  origin: string | null;
};

const isTracking = (v: unknown): v is TrackingProvider => TRACKING_PROVIDERS.some((p) => p === v);

/** The card's view of the page. It keeps the known shipping settings and presence flags only, so nothing else reaches the browser. */
export function providersViewFrom(res: ProvidersPageResponse, orgId: string | null, origin: string | null): ProvidersView {
  const setting = (name: string) => res.settings[`shipping.${name}`] ?? undefined;
  const rates = setting("rateProvider");
  const tracking = setting("trackingProvider");
  const secrets = Object.fromEntries([...SECRET_NAMES].map((name) => [name, res.secrets[name] === true]));
  const ignored = Object.fromEntries(Object.entries(res.ignored ?? {}).filter(([name]) => name.startsWith("shipping.")));
  return {
    orgId,
    ...(isTracking(rates) ? { rateProvider: rates } : {}),
    trackingProvider: isTracking(tracking) ? tracking : "none",
    shipbobChannelId: setting("shipbobChannelId") ?? "",
    shipbobShippingMethod: setting("shipbobShippingMethod") ?? "",
    secrets,
    ignored,
    origin,
  };
}

/** A public engine origin from a configured URL: http(s) only, no user name or password, no query or fragment, no trailing slash. */
export function publicOrigin(raw: string | null | undefined): string | null {
  const url = URL.parse((raw ?? "").trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** True for a plain http origin that is not this machine: a ?token= on such an address would travel in the clear. */
export function insecureOrigin(origin: string | null): boolean {
  const url = URL.parse(origin ?? "");
  if (!url || url.protocol !== "http:") return false;
  return !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** The address a provider posts to: `<origin>/webhooks/shipping/<provider>/<orgId>`. Never carries a token; without an origin it is the path. */
export function webhookEndpoint(origin: string | null, provider: WebhookProvider, orgId: string): string {
  return `${origin ?? ""}/webhooks/shipping/${provider}/${encodeURIComponent(orgId.toLowerCase())}`;
}

// ---- the plain settings ------------------------------------------------------------------------------------------------

export const CHANNEL_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const SHIPPING_METHOD_MAX = 100;

export type ProviderForm = {
  "shipping.trackingProvider": string;
  "shipping.shipbobChannelId": string;
  "shipping.shipbobShippingMethod": string;
};

export const formFrom = (view: ProvidersView): ProviderForm => ({
  "shipping.trackingProvider": view.trackingProvider,
  "shipping.shipbobChannelId": view.shipbobChannelId,
  "shipping.shipbobShippingMethod": view.shipbobShippingMethod,
});

/** The field problems a person can fix before anything is sent. Empty values are allowed: they clear the setting. */
export function validateProviderForm(form: ProviderForm): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!isTracking(form["shipping.trackingProvider"])) errors["shipping.trackingProvider"] = "Choose None, ShipEngine or EasyPost.";
  const channel = form["shipping.shipbobChannelId"].trim();
  if (channel && !CHANNEL_ID.test(channel)) errors["shipping.shipbobChannelId"] = "Use up to 64 letters, digits, hyphens or underscores.";
  if (form["shipping.shipbobShippingMethod"].trim().length > SHIPPING_METHOD_MAX) errors["shipping.shipbobShippingMethod"] = `Use at most ${SHIPPING_METHOD_MAX} characters.`;
  return errors;
}

/** PATCH /settings's body for the changed fields only: `{ shipping: { field: value | null } }`. A blank text field is null (unset). */
export function providerSettingsPatch(form: ProviderForm, changed: readonly (keyof ProviderForm)[]): { shipping: Record<string, string | null> } | null {
  if (!changed.length) return null;
  const shipping: Record<string, string | null> = {};
  for (const name of changed) shipping[name.slice("shipping.".length)] = form[name].trim() || null;
  return { shipping };
}

// ---- sealed secrets ----------------------------------------------------------------------------------------------------

export const SECRET_MAX = 32_768;

/**
 * Turns what was typed into POST /settings/secrets's body, or the reason it cannot be sent. The caller clears the input before it sends, whatever this
 * answers: the value lives in the request body only, never in a URL, a log, storage or the page's state after submit.
 */
export function secretSubmission(name: string, typed: string, mode?: "test" | "live"): { ok: true; body: { name: string; value: string } } | { ok: false; error: string } {
  if (!SECRET_NAMES.has(name)) return { ok: false, error: "Unknown credential." };
  const value = typed.trim();
  if (!value) return { ok: false, error: "Enter a value, or choose Clear to keep the stored one." };
  if (value.length > SECRET_MAX || value.includes("\0")) return { ok: false, error: `Enter up to ${SECRET_MAX} characters of plain text.` };
  // Match the engine's EasyPost probe. The key determines the mode.
  if (name === "shipping.easypostApiKey" && mode && value.startsWith("EZTK") !== (mode === "test")) {
    return { ok: false, error: "The API key does not match the selected mode. Check the mode and enter the matching key." };
  }
  return { ok: true, body: { name, value } };
}

/** The status a secret's badge shows. "Unreadable" is a stored value the engine cannot open (a rotated key): replace it. */
export function secretStatus(isSet: boolean, ignored: string | undefined): { label: string; tone: "success" | "neutral" | "warning" } {
  if (ignored) return { label: `Not in use: ${ignored}`, tone: "warning" };
  return isSet ? { label: "Configured", tone: "success" } : { label: "Not set", tone: "neutral" };
}
