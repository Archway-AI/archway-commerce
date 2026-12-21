// Runs a store-profile.json against a shop's admin API. `AdminApi` is one request to /admin/v1/orgs/:orgId: the command line
// (scripts/store-profile.ts) sends it over HTTP with the operator's key, a test sends it to the app in memory. Every write goes through the governed
// endpoint, so it is checked, recorded and approved as if a person made it in the Admin; a write that waits for approval stops the apply.
import { planProfile } from "./profile.ts";
import type { ProfileStep, ShopSnapshot, StoreProfile } from "./profile.ts";

export type AdminApi = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: unknown }>;

/** What each admin API read answers, as far as readSnapshot reads it. */
type Answers = {
  "/shop": ShopSnapshot["shop"];
  "/checkout-theme": ShopSnapshot["checkoutTheme"];
  "/checkout-settings": ShopSnapshot["checkoutSettings"];
  "/checkout-blocks": ShopSnapshot["checkoutBlocks"];
  "/policies": { policies: { type: string; bodyHtml: string }[] };
  "/notifications": { notifications: ShopSnapshot["notifications"] };
  "/shipping": { zones: ShopSnapshot["shipping"]["zones"] };
  "/markets": { markets: ShopSnapshot["markets"] };
  "/exchange-rates": { exchangeRates: ShopSnapshot["exchangeRates"] };
};

async function get<P extends keyof Answers>(api: AdminApi, path: P): Promise<Answers[P]> {
  const res = await api("GET", path);
  if (res.status !== 200) throw new Error(`GET ${path} answered ${res.status}: ${JSON.stringify(res.json).slice(0, 300)}`);
  return res.json as Answers[P];
}

/** What the shop has now, from the admin API's reads. */
export async function readSnapshot(api: AdminApi): Promise<ShopSnapshot> {
  const [shop, theme, checkoutSettings, checkoutBlocks, policies, notifications, shipping, markets, rates] = await Promise.all([
    get(api, "/shop"), get(api, "/checkout-theme"), get(api, "/checkout-settings"), get(api, "/checkout-blocks"), get(api, "/policies"), get(api, "/notifications"), get(api, "/shipping"), get(api, "/markets"), get(api, "/exchange-rates"),
  ]);
  return {
    shop: {
      version: shop.version, address: shop.address, currencyCode: shop.currencyCode,
      name: shop.name, email: shop.email, contactEmail: shop.contactEmail, ianaTimezone: shop.ianaTimezone, unitSystem: shop.unitSystem, weightUnit: shop.weightUnit,
      brand: { slogan: shop.brand.slogan, shortDescription: shop.brand.shortDescription, logoUrl: shop.brand.logoUrl, squareLogoUrl: shop.brand.squareLogoUrl, coverUrl: shop.brand.coverUrl },
    },
    checkoutTheme: { theme: theme.theme, version: theme.version },
    checkoutSettings, checkoutBlocks,
    policies: policies.policies.map((p) => ({ type: p.type, body: p.bodyHtml })),
    notifications: notifications.notifications.map((n) => ({
      handle: n.handle, enabled: n.enabled, canDisable: n.canDisable, subject: n.subject, defaultSubject: n.defaultSubject, copy: n.copy, version: n.version,
    })),
    shipping: {
      zones: shipping.zones.map((z) => ({
        id: z.id, version: z.version, name: z.name, countries: z.countries, regions: z.regions, active: z.active,
        rates: z.rates.map((r) => ({
          id: r.id, version: r.version, name: r.name, kind: r.kind, amountMinor: r.amountMinor, minWeightGrams: r.minWeightGrams, maxWeightGrams: r.maxWeightGrams,
          minSubtotalMinor: r.minSubtotalMinor, maxSubtotalMinor: r.maxSubtotalMinor, freeOverMinor: r.freeOverMinor, active: r.active,
        })),
      })),
    },
    markets: markets.markets.map((m) => ({
      uuid: m.uuid, version: m.version, handle: m.handle, name: m.name, enabled: m.enabled, regions: m.regions, currencySettings: { baseCurrency: m.currencySettings.baseCurrency, roundingEnabled: m.currencySettings.roundingEnabled },
    })),
    exchangeRates: rates.exchangeRates.map((r) => ({ quoteCurrency: r.quoteCurrency, rate: r.rate })),
  };
}

export type ApplyResult = {
  applied: ProfileStep[];
  /** The first write the API did not make (refused, or held for approval), and its answer; nothing after it ran. */
  failed: { step: ProfileStep; status: number; answer: unknown } | null;
};

/** Plans the profile against the shop as it is now and makes the writes in order. A second run with the same file sends nothing. */
export async function applyProfile(api: AdminApi, profile: StoreProfile): Promise<ApplyResult> {
  const steps = planProfile(await readSnapshot(api), profile);
  const zoneIds = new Map<string, string>();
  const applied: ProfileStep[] = [];
  for (const planned of steps) {
    // The zone's name stays in `zone`, never in the path text, so no character of it can change the path.
    const zoneId = planned.zone === undefined ? undefined : zoneIds.get(planned.zone);
    if (planned.zone !== undefined && zoneId === undefined) return { applied, failed: { step: planned, status: 0, answer: { error: `the zone "${planned.zone}" was not created` } } };
    const step = zoneId === undefined ? planned : { ...planned, path: planned.path.replace("{zone}", encodeURIComponent(zoneId)) };
    const res = await api(step.method, step.path, step.body);
    // 200 or 201 is done; 202 means the write waits for a person's approval, so the steps after it would build on a change not made yet.
    if (res.status !== 200 && res.status !== 201) return { applied, failed: { step, status: res.status, answer: res.json } };
    if (step.method === "POST" && step.path === "/shipping/zones") zoneIds.set(String(step.body.name), String((res.json as { id?: unknown }).id));
    applied.push(step);
  }
  return { applied, failed: null };
}
