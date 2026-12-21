// Shopify's customer-events shapes (the Web Pixels API standard events), narrowed to the fields Archway reads. Every event carries `id`, the
// event_id: the collector, the server-side adapters and the metrics dedupe on it.

export const STANDARD_EVENTS = [
  "page_viewed", "product_viewed", "collection_viewed", "search_submitted", "product_added_to_cart", "product_removed_from_cart", "cart_viewed",
  "checkout_started", "checkout_contact_info_submitted", "checkout_address_info_submitted", "checkout_shipping_info_submitted", "payment_info_submitted", "checkout_completed",
  "alert_displayed", "ui_extension_errored",
] as const;
export type StandardEventName = (typeof STANDARD_EVENTS)[number];
export const isStandardEvent = (name: string): name is StandardEventName => (STANDARD_EVENTS as readonly string[]).includes(name);

export type Money = { amount: number; currencyCode: string };
export type Image = { src: string };
export type Product = { id: string; title: string; vendor?: string; type?: string; url?: string };
export type ProductVariant = { id: string; title: string; price: Money; sku?: string | null; image?: Image | null; product: Product; untranslatedTitle?: string };
export type CartLine = { cost: { totalAmount: Money }; merchandise: ProductVariant; quantity: number };
export type Cart = { id?: string | null; cost: { totalAmount: Money }; lines: CartLine[]; totalQuantity: number };
export type CheckoutLineItem = { id?: string; quantity: number; title: string; variant: ProductVariant | null; discountAllocations?: unknown[] };
export type Checkout = {
  token?: string; currencyCode: string; subtotalPrice: Money; totalPrice: Money; totalTax?: Money; shippingLine?: { price: Money; title?: string } | null;
  lineItems: CheckoutLineItem[]; discountApplications?: unknown[]; email?: string | null; phone?: string | null; shippingAddress?: Record<string, unknown> | null; billingAddress?: Record<string, unknown> | null;
  order?: { id: string; customer?: { id?: string | null; isFirstOrder?: boolean } | null } | null; transactions?: { amount: Money; gateway?: string }[];
};

/** `data` of each standard event. */
export type EventData = {
  page_viewed: Record<string, never>;
  product_viewed: { productVariant: ProductVariant };
  collection_viewed: { collection: { id: string; title: string; productVariants: ProductVariant[] } };
  search_submitted: { searchResult: { query: string; productVariants: ProductVariant[] } };
  product_added_to_cart: { cartLine: CartLine | null };
  product_removed_from_cart: { cartLine: CartLine | null };
  cart_viewed: { cart: Cart | null };
  checkout_started: { checkout: Checkout };
  checkout_contact_info_submitted: { checkout: Checkout };
  checkout_address_info_submitted: { checkout: Checkout };
  checkout_shipping_info_submitted: { checkout: Checkout };
  payment_info_submitted: { checkout: Checkout };
  checkout_completed: { checkout: Checkout };
  alert_displayed: Record<string, unknown>;
  ui_extension_errored: Record<string, unknown>;
};

export type PixelContext = {
  document: { location: { href: string; pathname: string; search: string; hash?: string; host?: string; origin?: string }; referrer: string; title: string };
  navigator: { language: string; languages?: string[]; userAgent: string; cookieEnabled?: boolean };
  window?: { innerHeight?: number; innerWidth?: number; screen?: { width: number; height: number } };
};

/** What a subscriber receives (Shopify's PixelEventsStandardEvent). */
export type PixelEvent<N extends StandardEventName = StandardEventName> = {
  id: string;
  name: N;
  timestamp: string;
  clientId: string;
  context: PixelContext;
  data: EventData[N];
};
export type CustomEvent = { id: string; name: string; timestamp: string; clientId: string; context: PixelContext; customData: unknown };

/** One event on the wire to POST /api/collect. `event_id` is the event's `id`; `sessionId` is the pixel's session. */
export type WireEvent = { event_id: string; name: string; timestamp: string; clientId: string; sessionId: string; context: PixelContext; data: unknown };
export type WireBatch = { token?: string; sentAt: string; consent: { analytics: true; marketing: boolean; preferences?: boolean; sale_of_data?: boolean }; events: WireEvent[] };
