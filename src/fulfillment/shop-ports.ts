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

export function carrierPortsFromSettings({ shipping }: ShopSettings, opts: TrackingOptions = {}): CarrierPorts {
  const provider = shipping.trackingProvider;
  if (provider !== "shipengine" && provider !== "easypost") return {};
  const apiKey = provider === "shipengine" ? shipping.shipengineApiKey : shipping.easypostApiKey;
  if (!apiKey?.trim()) return {};
  const Adapter = provider === "shipengine" ? ShipEngineTracking : EasyPostTracking;
  return Object.fromEntries(CARRIERS.map(({ key }) => [key, new Adapter({ carrier: key, apiKey, baseUrl: opts.baseUrls?.[provider] })]));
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
      token, channelId: shipping.shipbobChannelId, shippingMethod: shipping.shipbobShippingMethod, baseUrl: opts.baseUrls?.shipbob, fetch: opts.fetch,
    });
  }
  const apiKey = shipping.shipstationApiKey?.trim();
  const apiSecret = shipping.shipstationApiSecret?.trim();
  if (apiKey && apiSecret) ports.shipstation = new ShipStationFulfillmentProvider({ apiKey, apiSecret, baseUrl: opts.baseUrls?.shipstation, fetch: opts.fetch });
  return ports;
}

/** Where the rate providers' APIs live, and their deadlines. Only a caller (a test's local server, ops) sets a base URL: a shop's settings never name a host. */
export type RateOptions = { baseUrls?: Partial<Record<"shipengine" | "easypost", string>>; rateTimeoutMs?: number };

type RatesLabels = ShippingRatePort & LabelPort;

/** The shop's live-rate provider with its sealed key, or null when it has none (rateProvider none or unset, or no key for the provider). */
function ratesLabelsFromSettings({ shipping }: ShopSettings, opts: RateOptions): RatesLabels | null {
  const provider = shipping.rateProvider;
  if (provider !== "shipengine" && provider !== "easypost") return null;
  const apiKey = (provider === "shipengine" ? shipping.shipengineApiKey : shipping.easypostApiKey)?.trim();
  if (!apiKey) return null;
  const ids = rateCarrierIds(shipping.rateCarrierIds);
  const baseUrl = opts.baseUrls?.[provider];
  if (provider === "shipengine") {
    // ShipEngine asks named carrier accounts only: without one there is nothing to quote, and checkout keeps the shop's own rates.
    if (!ids.length) return null;
    return new ShipEngineRatesLabels({ apiKey, baseUrl, carriers: Object.fromEntries(ids.map((id) => [id, id])), rateTimeoutMs: opts.rateTimeoutMs });
  }
  return new EasyPostRatesLabels({ apiKey, baseUrl, carrierAccounts: ids.length ? ids : undefined, rateTimeoutMs: opts.rateTimeoutMs });
}

/** The shop's live checkout rate port (ShipEngine or EasyPost with the shop's sealed key), or null when live rates are off. */
export function ratePortFromSettings(settings: ShopSettings, opts: RateOptions = {}): ShippingRatePort | null {
  return ratesLabelsFromSettings(settings, opts);
}

/** The label port of the same provider (the rate it quoted is bought there), or null when the shop has no live-rate provider. */
export function labelPortFromSettings(settings: ShopSettings, opts: RateOptions = {}): LabelPort | null {
  return ratesLabelsFromSettings(settings, opts);
}
