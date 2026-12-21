import { rateCarrierIds } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { EasyPostRatesLabels } from "./adapters/easypost-rates-labels.ts";
import { ShipEngineRatesLabels } from "./adapters/shipengine-rates-labels.ts";
import type { LabelPort } from "./label-port.ts";
import type { ShippingRatePort } from "./rate-port.ts";
import { EasyPostTracking } from "./adapters/easypost-tracking.ts";
import { ShipBobFulfillmentProvider } from "./adapters/shipbob.ts";
import { ShipEngineTracking } from "./adapters/shipengine-tracking.ts";
import { ShipStationFulfillmentProvider } from "./adapters/shipstation.ts";
import type { CarrierPorts } from "./carrier-port.ts";
import { CARRIERS } from "./carriers.ts";
import type { FulfillmentPorts } from "./port.ts";
import { StubFulfillmentProvider } from "./stub.ts";

export type TrackingOptions = { baseUrls?: Partial<Record<"shipengine" | "easypost", string>> };

/** The provider whose API a rate, label or tracking provider speaks: Archway Shipping's managed accounts are EasyPost accounts. */
export const hostOf = (provider: string): "shipengine" | "easypost" => (provider === "shipengine" ? "shipengine" : "easypost");

/** The sealed key of one label provider, or undefined when the shop has none. */
export function labelKeyOf(shipping: ShopSettings["shipping"], provider: string): string | undefined {
  const key = provider === "shipengine" ? shipping.shipengineApiKey : provider === "easypost" ? shipping.easypostApiKey
    : provider === "archway_shipping" ? shipping.archwayManagedApiKey : undefined;
  return key?.trim() || undefined;
}

export function carrierPortsFromSettings({ shipping }: ShopSettings, opts: TrackingOptions = {}): CarrierPorts {
  const provider = shipping.trackingProvider;
  if (provider !== "shipengine" && provider !== "easypost" && provider !== "archway_shipping") return {};
  const apiKey = labelKeyOf(shipping, provider);
  if (!apiKey) return {};
  const Adapter = provider === "shipengine" ? ShipEngineTracking : EasyPostTracking;
  return Object.fromEntries(CARRIERS.map(({ key }) => [key, new Adapter({ carrier: key, apiKey, baseUrl: opts.baseUrls?.[hostOf(provider)] })]));
}

/** Where a 3PL's API lives. Only a caller (a test's local server) sets it: a shop's settings never name a host, so a shop cannot point Commerce elsewhere. */
export type FulfillmentOptions = { baseUrls?: Partial<Record<"shipbob" | "shipstation", string>>; fetch?: typeof fetch };

const stub = new StubFulfillmentProvider();

/** The providers a shop's fulfilments can go through: the stub, and each 3PL whose sealed credentials the shop has set, with those credentials. */
export function fulfillmentPortsFromSettings({ shipping }: ShopSettings, opts: FulfillmentOptions = {}): FulfillmentPorts {
  const ports: FulfillmentPorts = { stub };
  const token = shipping.shipbobToken?.trim();
  if (token) {
    ports.shipbob = new ShipBobFulfillmentProvider({
      token, channelId: shipping.shipbobChannelId, shippingMethod: shipping.shipbobShippingMethod,
      environment: shipping.shipbobEnvironment === "sandbox" ? "sandbox" : "production", baseUrl: opts.baseUrls?.shipbob, fetch: opts.fetch,
    });
  }
  const apiKey = shipping.shipstationApiKey?.trim();
  const apiSecret = shipping.shipstationApiSecret?.trim();
  if (apiKey && apiSecret) ports.shipstation = new ShipStationFulfillmentProvider({ apiKey, apiSecret, baseUrl: opts.baseUrls?.shipstation, fetch: opts.fetch });
  return ports;
}

/** Where the rate providers' APIs live, and their deadlines. Only a caller (a test's local server, ops) sets a base URL: a shop's settings never name a host. */
export type RateOptions = { baseUrls?: Partial<Record<"shipengine" | "easypost", string>>; rateTimeoutMs?: number; env?: NodeJS.ProcessEnv };

type RatesLabels = ShippingRatePort & LabelPort;

/** The shop's live-rate provider with its sealed key, or null when it has none (rateProvider none or unset, or no key for the provider). */
function ratesLabelsFromSettings({ shipping }: ShopSettings, opts: RateOptions): RatesLabels | null {
  const provider = shipping.rateProvider;
  if (provider !== "shipengine" && provider !== "easypost" && provider !== "archway_shipping") return null;
  const apiKey = labelKeyOf(shipping, provider);
  if (!apiKey) return null;
  const ids = rateCarrierIds(shipping.rateCarrierIds);
  const baseUrl = opts.baseUrls?.[hostOf(provider)];
  if (provider === "shipengine") {
    // ShipEngine asks named carrier accounts only: without one there is nothing to quote, and checkout keeps the shop's own rates.
    if (!ids.length) return null;
    return new ShipEngineRatesLabels({ apiKey, baseUrl, carriers: Object.fromEntries(ids.map((id) => [id, id])), rateTimeoutMs: opts.rateTimeoutMs });
  }
  // A shop on Archway Shipping that names no carrier accounts gets the platform's negotiated ones.
  const env = opts.env ?? process.env;
  const accounts = ids.length || provider !== "archway_shipping" ? ids : rateCarrierIds(env.ARCHWAY_SHIPPING_CARRIER_IDS);
  return new EasyPostRatesLabels({ provider, apiKey, baseUrl, carrierAccounts: accounts.length ? accounts : undefined, rateTimeoutMs: opts.rateTimeoutMs });
}

/**
 * The port that voids a label `provider` sold, whatever provider the shop uses now, with that provider's still-sealed key (`key` replaces it: the key
 * of the managed account the label was bought through). Null when the shop holds no key for it.
 */
export function voidPortFromSettings({ shipping }: ShopSettings, provider: string, opts: RateOptions = {}, key?: string | null): LabelPort | null {
  if (provider !== "shipengine" && provider !== "easypost" && provider !== "archway_shipping") return null;
  const apiKey = key || labelKeyOf(shipping, provider);
  if (!apiKey) return null;
  const baseUrl = opts.baseUrls?.[hostOf(provider)];
  return provider === "shipengine" ? new ShipEngineRatesLabels({ apiKey, baseUrl, carriers: {} }) : new EasyPostRatesLabels({ provider, apiKey, baseUrl });
}

/** The shop's live checkout rate port (ShipEngine or EasyPost with the shop's sealed key), or null when live rates are off. */
export function ratePortFromSettings(settings: ShopSettings, opts: RateOptions = {}): ShippingRatePort | null {
  return ratesLabelsFromSettings(settings, opts);
}

/** The label port of the same provider (the rate it quoted is bought there), or null when the shop has no live-rate provider. */
export function labelPortFromSettings(settings: ShopSettings, opts: RateOptions = {}): LabelPort | null {
  return ratesLabelsFromSettings(settings, opts);
}
