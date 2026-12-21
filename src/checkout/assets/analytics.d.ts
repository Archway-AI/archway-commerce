export type AnalyticsMoneyInput = { amount?: number | string };
export type AnalyticsMoney = { amount: number; currencyCode: string };
export type AnalyticsAttribute = { key: string; value: string };
export type AnalyticsAddress = Record<"firstName" | "lastName" | "address1" | "address2" | "city" | "province" | "provinceCode" | "zip" | "country" | "countryCode" | "phone", string | null>;
export type AnalyticsLineItem = {
  id?: string;
  quantity: number;
  title: string;
  finalLinePrice?: AnalyticsMoney;
  discountAllocations?: { amount: AnalyticsMoney; discountApplication: Record<string, unknown> }[];
  properties?: AnalyticsAttribute[];
  variant: {
    id: string; title: string; sku: string | null; price: AnalyticsMoney; image?: { src: string } | null;
    product: { id: string; title: string; url?: string; type?: string; vendor?: string };
  };
};
export type BlockMetadata = { blockId: string; blockType: string; slot: string; sourceApp: string; cartToken: string; experimentId?: string; variantKey?: string };
export type AnalyticsCheckoutInput = {
  blockPlacements?: BlockMetadata[];
  checkout_experiments?: Record<string, string>;
  token?: string;
  currencyCode?: string;
  subtotalPrice?: AnalyticsMoneyInput;
  shippingLine?: { price?: AnalyticsMoneyInput };
  totalTax?: AnalyticsMoneyInput;
  totalPrice?: AnalyticsMoneyInput;
  discountApplications?: readonly Record<string, unknown>[];
  lineItems?: readonly Record<string, unknown>[];
  order?: { id: string; customer?: { id: string; isFirstOrder: boolean } | null };
  email?: string;
  discountsAmount?: AnalyticsMoneyInput;
  attributes?: readonly AnalyticsAttribute[];
  shippingAddress?: Record<string, unknown> | null;
  billingAddress?: Record<string, unknown> | null;
  phone?: string | null;
};
export type AnalyticsCheckout = {
  block?: BlockMetadata & { currencyCode: string; subtotal: number };
  checkout_experiments?: Record<string, string>;
  token: string;
  currencyCode: string;
  subtotalPrice: AnalyticsMoney;
  shippingLine: { price: AnalyticsMoney };
  totalTax: AnalyticsMoney;
  totalPrice: AnalyticsMoney;
  discountsAmount: AnalyticsMoney;
  discountApplications: Record<string, unknown>[];
  attributes: AnalyticsAttribute[];
  lineItems: AnalyticsLineItem[];
  order?: { id: string; customer?: { id: string; isFirstOrder: boolean } | null };
  email?: string;
  shippingAddress?: AnalyticsAddress | null;
  billingAddress?: AnalyticsAddress | null;
  phone?: string | null;
};
export type AnalyticsEvent = {
  name: string;
  id: string;
  timestamp: string;
  clientId: string;
  context: { document: { location: { href: string } } };
  data: { checkout: AnalyticsCheckout; reason?: string };
};

export const EVENT_NAMES: string[];
export function blockFields(name: string, checkout: AnalyticsCheckoutInput, block?: BlockMetadata): Pick<AnalyticsCheckout, "block" | "checkout_experiments">;
export function clientIdFrom(doc: { cookie: string }, win?: { crypto: { randomUUID(): string }; location?: { protocol: string } }): string;
export function publicHref(location: { origin: string; pathname: string }): string;
export function buildEvent(name: string, input: { checkout: AnalyticsCheckoutInput; email?: string; marketing?: boolean; clientId: string; href: string; id: string; now: Date; reason?: string; block?: BlockMetadata }): AnalyticsEvent;
export function eventIdFor(name: string, checkout: AnalyticsCheckoutInput, win?: { crypto: { randomUUID(): string } }): string;
export function majorOf(minor: unknown, divisor: unknown): number | null;
export function totalsOf(session: unknown): Pick<AnalyticsCheckoutInput, "shippingLine" | "totalTax" | "totalPrice">;
export function liveFigures(session: unknown, page?: { giftCard?: boolean; subscription?: boolean }): Pick<AnalyticsCheckoutInput, "shippingLine" | "totalTax" | "totalPrice">;
export function shippingKey(session: unknown): string;
export function emit(event: AnalyticsEvent, win?: Record<string, unknown>): void;
export function createTracker(checkout: AnalyticsCheckoutInput, win?: Record<string, unknown>, doc?: { cookie: string }, opts?: { assumeConsent?: boolean; consentMode?: string; collect?: { url: string; sessionId: string } }): { interact(blockId: string): void; setEmail(value: string): void; update(figures: Pick<AnalyticsCheckoutInput, "shippingLine" | "totalTax" | "totalPrice">): void; track(name: string, detail?: { reason?: string }): void };
export function consentFrom(win?: Record<string, unknown>, assume?: boolean, policy?: { mode?: string; cookie?: string }): { analytics: boolean; marketing: boolean };
/** Consent by purpose: analytics, marketing, preferences and sale of data. */
export type ConsentPurposes = { analytics: boolean; marketing: boolean; preferences: boolean; saleOfData: boolean };
export function cookieConsent(cookie: string): ConsentPurposes | null;
export function consentPurposes(win?: Record<string, unknown>, assume?: boolean, policy?: { mode?: string; cookie?: string }): ConsentPurposes;
export function matchSignals(cookie: string): { fbp?: string; fbc?: string; gclid?: string };
export function collectBody(event: AnalyticsEvent, opts: { sessionId: string; consent: { analytics: boolean; marketing: boolean }; cookie: string }): {
  sessionId: string; consent: { analytics: true; marketing: boolean }; match?: { fbp?: string; fbc?: string; gclid?: string };
  events: { event_id: string; name: string; timestamp: string; clientId: string; context: unknown; data: { checkout: Record<string, unknown> } }[];
};
export function clearClientId(doc: { cookie: string }, win?: { location?: { protocol: string } }): void;
