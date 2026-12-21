// Stage 2, merchandising, all through the governed admin API (the builder's key is an owner's, so level-1 actions are self-approved). Every step reads first and
// writes only what is missing or different, so a second run writes nothing and leaves no governance request behind.
import { log, toMinor } from "./lib.ts";
import type { Admin } from "./lib.ts";

type Handles = Map<string, { id: string; version: number; variants: { id: string; sku: string | null }[] }>;

export async function productIds(admin: Admin, handles: string[]): Promise<Handles> {
  const out: Handles = new Map();
  for (const h of handles) {
    const { product } = await admin.get(`/products?handle=${h}`);
    if (!product) throw new Error(`product ${h} is not in the shop`);
    out.set(h, product);
  }
  return out;
}

// ---- collections -----------------------------------------------------------------------------------------

type Rule = { column: string; relation: string; condition: string };
const SMART: { handle: string; title: string; description: string; rules: Rule[]; disjunctive?: boolean; sortOrder?: string }[] = [
  { handle: "tees", title: "Tees", description: "Everyday tees in organic cotton and recycled fabrics.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Shirts" }], sortOrder: "best_selling" },
  { handle: "sweatshirts", title: "Sweatshirts and hoodies", description: "Crewnecks, half zips and hoodies.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Sweatshirts" }] },
  { handle: "pants-and-shorts", title: "Pants and shorts", description: "Joggers, leggings and shorts.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Pants" }, { column: "TYPE", relation: "EQUALS", condition: "Shorts" }], disjunctive: true },
  { handle: "sneakers", title: "Sneakers", description: "Leather, canvas and running shoes.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Shoes" }] },
  { handle: "outerwear", title: "Outerwear", description: "Puffers, shells and windbreakers.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Outerwear" }] },
  { handle: "accessories", title: "Accessories", description: "Sunglasses, hats, scarves and socks.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Accessories" }] },
  { handle: "bags", title: "Bags", description: "Packs and totes.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Bags" }] },
  { handle: "home", title: "Home", description: "Mugs, bottles and candles.", rules: [{ column: "TYPE", relation: "EQUALS", condition: "Home" }] },
  { handle: "sale", title: "Sale", description: "Reduced prices.", rules: [{ column: "IS_PRICE_REDUCED", relation: "EQUALS", condition: "true" }], sortOrder: "price" },
  { handle: "new-arrivals", title: "New arrivals", description: "Just in.", rules: [{ column: "TAG", relation: "EQUALS", condition: "new" }], sortOrder: "created" },
  { handle: "womens", title: "Women", description: "Cuts for women.", rules: [{ column: "TAG", relation: "EQUALS", condition: "womens" }] },
  { handle: "mens", title: "Men", description: "Cuts for men.", rules: [{ column: "TAG", relation: "EQUALS", condition: "mens" }] },
  { handle: "under-50", title: "Under $50", description: "Good things for less.", rules: [{ column: "VARIANT_PRICE", relation: "LESS_THAN", condition: "50" }], sortOrder: "price" },
];
const MANUAL: { handle: string; title: string; description: string; products: string[] }[] = [
  { handle: "staff-picks", title: "Staff picks", description: "What the team wears.", products: ["hoodie", "canvas-sneakers", "men-t-shirt", "puffer", "frontpack", "black-sunnies"] },
  { handle: "gifts", title: "Gifts", description: "Ideas under the tree.", products: ["gift-card", "ceramic-mug", "soy-candle", "steel-bottle", "wool-scarf", "field-watch", "beanie"] },
];

async function ensureCollection(admin: Admin, c: { handle: string; title: string; description: string; sortOrder?: string }) {
  const { collection } = await admin.get(`/collections?handle=${c.handle}`);
  if (collection) return collection as { id: string; gid: string; version: number };
  const made = await admin.ok("POST", "/collections", { handle: c.handle, title: c.title, description: c.description, ...(c.sortOrder ? { sortOrder: c.sortOrder } : {}), seo: { title: `${c.title} | Archway Pilot Store`, description: c.description } });
  return { id: made.id as string, gid: "", version: made.version as number };
}

export async function collections(admin: Admin, storefrontToken: string): Promise<void> {
  let made = 0;
  for (const s of SMART) {
    const before = (await admin.get(`/collections?handle=${s.handle}`)).collection;
    const c = await ensureCollection(admin, s);
    if (!before) made++;
    const wanted = { appliedDisjunctively: !!s.disjunctive, rules: s.rules };
    const have = before?.ruleSet ? { appliedDisjunctively: !!before.ruleSet.appliedDisjunctively, rules: before.ruleSet.rules.map((r: Rule) => ({ column: r.column, relation: r.relation, condition: r.condition })) } : null;
    if (JSON.stringify(have) !== JSON.stringify(wanted)) {
      const { collection } = await admin.get(`/collections?handle=${s.handle}`);
      await admin.ok("PUT", `/collections/${c.id}/rules`, { ruleSet: wanted, expectedVersion: collection.version });
    }
  }
  for (const m of MANUAL) {
    const before = (await admin.get(`/collections?handle=${m.handle}`)).collection;
    const c = await ensureCollection(admin, m);
    if (!before) made++;
    const members = await collectionMembers(admin, storefrontToken, m.handle);
    const ids = await productIds(admin, m.products);
    let version = (await admin.get(`/collections?handle=${m.handle}`)).collection.version as number;
    for (const [handle, p] of ids) {
      if (members.has(handle)) continue;
      const r = await admin.ok("PUT", `/collections/${c.id}/products/${p.id}`, { expectedVersion: version });
      version = r.version ?? version + 1;
    }
  }
  log("merchandising", `collections: ${made} created (${SMART.length} smart, ${MANUAL.length} manual)`);
}

/** What the Storefront API says a collection holds, by product handle. */
async function collectionMembers(admin: Admin, token: string, handle: string): Promise<Set<string>> {
  const res = await fetch(`${admin.baseUrl}/api/2026-10/graphql.json`, {
    method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
    body: JSON.stringify({ query: `{ collection(handle: "${handle}") { products(first: 250) { nodes { handle } } } }` }),
  });
  const body = (await res.json()) as any;
  return new Set((body.data?.collection?.products?.nodes ?? []).map((n: any) => n.handle));
}

// ---- redirects -------------------------------------------------------------------------------------------

const REDIRECTS = [
  { path: "/collections/shoes", target: "/collections/sneakers" },
  { path: "/collections/all-tees", target: "/collections/tees" },
  { path: "/products/classic-tee", target: "/products/men-t-shirt" },
  { path: "/pages/shipping", target: "/policies/shipping-policy" },
  { path: "/pages/contact-us", target: "/pages/about" },
];

export async function redirects(admin: Admin): Promise<void> {
  const { redirects: have } = await admin.get("/redirects");
  let made = 0;
  for (const r of REDIRECTS) {
    const hit = have.find((h: any) => h.path === r.path);
    if (hit?.target === r.target) continue;
    if (hit) await admin.ok("PATCH", `/redirects/${hit.id}`, { target: r.target, expectedVersion: hit.version });
    else await admin.ok("POST", "/redirects", r);
    made++;
  }
  log("merchandising", `redirects: ${made} written`);
}

// ---- a fixed bundle --------------------------------------------------------------------------------------

export async function bundle(admin: Admin): Promise<void> {
  const handle = "travel-kit";
  const { product: existing } = await admin.get(`/products?handle=${handle}`);
  if (existing) return log("merchandising", "bundle: travel-kit is there");
  const parts = await productIds(admin, ["gym-bag", "aviators", "canvas-tote"]);
  await admin.ok("POST", "/bundles", {
    title: "Travel Kit", handle, descriptionHtml: "<p>A gym bag, a pair of aviators and two totes, for one price. Stock is the components' stock.</p>", vendor: "Archway Goods", productType: "Bundles", tags: ["bundle", "gifts", "travel"],
    priceMinor: toMinor(150), components: [{ productId: parts.get("gym-bag")!.id, quantity: 1 }, { productId: parts.get("aviators")!.id, quantity: 1 }, { productId: parts.get("canvas-tote")!.id, quantity: 2 }],
  });
  log("merchandising", "bundle: travel-kit created (gym bag, aviators, two totes, 150.00)");
}

// ---- a subscription selling plan on two products ---------------------------------------------------------

export async function subscription(admin: Admin): Promise<void> {
  const name = "Subscribe and save";
  const { groups } = await admin.get("/selling-plan-groups");
  if (groups.some((g: any) => g.name === name)) return log("merchandising", `selling plans: "${name}" is there`);
  const on = await productIds(admin, ["soy-candle", "ankle-socks"]);
  await admin.ok("POST", "/selling-plan-groups", {
    name, appName: "Archway Subscriptions", options: ["Delivery frequency"],
    plans: [
      { name: "Deliver every month", options: ["Every month"], billing: { interval: "MONTH", intervalCount: 1 }, adjustment: { type: "percentage", value: 10 } },
      { name: "Deliver every 3 months", options: ["Every 3 months"], billing: { interval: "MONTH", intervalCount: 3 }, adjustment: { type: "percentage", value: 15 } },
    ],
    productIds: [...on.values()].map((p) => p.id),
  });
  log("merchandising", `selling plans: "${name}" on the soy candle and the ankle socks (10 and 15 percent off)`);
}

// ---- gift cards ------------------------------------------------------------------------------------------

/** The gift card product is in the catalogue (a product with denominations). One card with a known code and 100.00 on it is issued for the demo and the smoke journey. */
export const DEMO_GIFT_CARD = "PILOTGIFT100";
export async function giftCard(admin: Admin): Promise<void> {
  const { giftCards } = await admin.get("/gift-cards");
  if (giftCards.some((g: any) => g.lastCharacters === DEMO_GIFT_CARD.slice(-4) && g.note === "pilot-store demo card")) return log("merchandising", "gift card: the demo card is there");
  await admin.ok("POST", "/gift-cards", { initialValue: "100.00", code: DEMO_GIFT_CARD, note: "pilot-store demo card" });
  log("merchandising", "gift card: demo card issued, 100.00");
}

// ---- discounts -------------------------------------------------------------------------------------------

export const CODES = { welcome: "WELCOME10", summer: "SUMMER20" };
export async function discounts(admin: Admin): Promise<void> {
  const { discounts: have } = await admin.get("/discounts");
  const tees = (await admin.get("/collections?handle=tees")).collection;
  const wanted: { match: (d: any) => boolean; body: Record<string, unknown>; label: string }[] = [
    { label: `code ${CODES.welcome}: 10 percent off an order of 40.00 or more`, match: (d) => d.code === CODES.welcome, body: { method: "code", code: CODES.welcome, title: "Welcome, 10 percent off", kind: "percentage", class: "order", percentOff: "10", minSubtotalMinor: toMinor(40), appliesTo: "all", oncePerCustomer: true, active: true } },
    { label: `code ${CODES.summer}: 5.00 off`, match: (d) => d.code === CODES.summer, body: { method: "code", code: CODES.summer, title: "5.00 off", kind: "fixed_amount", class: "order", amountOffMinor: toMinor(5), currency: "USD", minSubtotalMinor: toMinor(25), appliesTo: "all", active: true } },
    { label: "automatic: 15 percent off an order of 150.00 or more", match: (d) => d.method === "automatic" && d.title === "Spend 150, save 15 percent", body: { method: "automatic", title: "Spend 150, save 15 percent", kind: "percentage", class: "order", percentOff: "15", minSubtotalMinor: toMinor(150), appliesTo: "all", active: true } },
    { label: "automatic buy 2 tees, get 1 tee free", match: (d) => d.method === "automatic" && d.title === "Buy 2 tees, get 1 free", body: { method: "automatic", title: "Buy 2 tees, get 1 free", kind: "buy_x_get_y", class: "product", appliesTo: "collections", collectionIds: [tees.id], buyQuantity: 2, getQuantity: 1, getAppliesTo: "collections", getCollectionIds: [tees.id], percentOff: "100", active: true } },
  ];
  let made = 0;
  for (const w of wanted) {
    if (have.some(w.match)) continue;
    await admin.ok("POST", "/discounts", w.body);
    made++;
  }
  log("merchandising", `discounts: ${made} created`);
}

// ---- shipping ---------------------------------------------------------------------------------------------

const ZONES: { name: string; countries: string[]; rates: { name: string; amountMinor: number; freeOverMinor?: number }[] }[] = [
  { name: "United States", countries: ["US"], rates: [{ name: "Standard (free over 75.00)", amountMinor: toMinor(6), freeOverMinor: toMinor(75) }, { name: "Express", amountMinor: toMinor(15) }] },
  { name: "Canada", countries: ["CA"], rates: [{ name: "Standard (free over 150.00)", amountMinor: toMinor(12), freeOverMinor: toMinor(150) }] },
  { name: "Rest of world", countries: ["*"], rates: [{ name: "International", amountMinor: toMinor(25) }] },
];

export async function shipping(admin: Admin): Promise<void> {
  const view = await admin.get("/shipping");
  let made = 0;
  for (const z of ZONES) {
    let zone = view.zones.find((x: any) => x.name === z.name);
    if (!zone) { zone = await admin.ok("POST", "/shipping/zones", { name: z.name, countries: z.countries, active: true }); made++; }
    const rates: any[] = view.zones.find((x: any) => x.name === z.name)?.rates ?? [];
    for (const r of z.rates) {
      if (rates.some((x) => x.name === r.name)) continue;
      await admin.ok("POST", `/shipping/zones/${zone.id}/rates`, { name: r.name, kind: "flat", amountMinor: r.amountMinor, ...(r.freeOverMinor ? { freeOverMinor: r.freeOverMinor } : {}), active: true });
      made++;
    }
  }
  if (!view.pickup.some((p: any) => p.name === "Pick up at the Retail store")) {
    await admin.ok("POST", "/shipping/pickup-rates", { name: "Pick up at the Retail store", amountMinor: 0, active: true });
    made++;
  }
  log("merchandising", `shipping: ${made} zones, rates and pickup written`);
}

// ---- shop policies ----------------------------------------------------------------------------------------

const POLICIES: Record<string, string> = {
  REFUND_POLICY: "<h2>Returns</h2><p>You can return any unworn item within 30 days of delivery for a full refund. Start a return from your order page. We refund to the card you paid with once the parcel reaches us.</p><p>Gift cards and final-sale items cannot be returned.</p>",
  SHIPPING_POLICY: "<h2>Shipping</h2><p>Orders ship from our warehouse within two business days. Standard shipping in the United States is 6.00 and free over 75.00. Express is 15.00. Canada is 12.00, free over 150.00. International is 25.00. You can also pick up at our Retail store at no charge.</p>",
  PRIVACY_POLICY: "<h2>Privacy</h2><p>We collect what we need to take your order: your name, address, email and payment details (held by our payment provider, not by us). We do not sell your data. Ask us to export or erase your data at any time.</p>",
  TERMS_OF_SERVICE: "<h2>Terms of service</h2><p>By using this store you agree to these terms. Prices are in US dollars. We may cancel an order that cannot be fulfilled and will refund it in full.</p>",
  CONTACT_INFORMATION: "<h2>Contact us</h2><p>Write to support@pilot.archway.test. We answer within one business day.</p>",
  SUBSCRIPTION_POLICY: "<h2>Subscriptions</h2><p>A subscription renews on the day you started it, every month or every three months. Skip, pause or cancel any time from your account, before the next renewal.</p>",
};

const POLICY_FIELD: Record<string, string> = {
  REFUND_POLICY: "refundPolicy", SHIPPING_POLICY: "shippingPolicy", PRIVACY_POLICY: "privacyPolicy", TERMS_OF_SERVICE: "termsOfService",
  CONTACT_INFORMATION: "contactInformation", SUBSCRIPTION_POLICY: "subscriptionPolicy",
};

export async function policies(admin: Admin, storefrontToken: string): Promise<void> {
  // What the Storefront API shows now: a policy already as wanted is not written, so a rerun asks governance for nothing.
  const query = `{ shop { ${Object.values(POLICY_FIELD).map((f) => `${f} { body }`).join(" ")} } }`;
  const res = await fetch(`${admin.baseUrl}/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": storefrontToken }, body: JSON.stringify({ query }) });
  const shown = ((await res.json()) as any).data?.shop ?? {};
  let changed = 0;
  for (const [type, body] of Object.entries(POLICIES)) {
    if (shown[POLICY_FIELD[type]]?.body === body) continue;
    await admin.ok("PUT", "/policies", { type, body });
    changed++;
  }
  log("merchandising", `policies: ${changed} written, ${Object.keys(POLICIES).length - changed} already as wanted`);
}

// ---- storefront filters -----------------------------------------------------------------------------------

/** The usual filters (availability, price, type, vendor, tag, the common options), added once; a shop that has filters is left alone. */
export async function filters(admin: Admin): Promise<void> {
  const { filters: have } = await admin.get("/filters/settings");
  if (have.length) return log("merchandising", `filters: ${have.length} are set`);
  await admin.ok("POST", "/filters/defaults", {});
  log("merchandising", "filters: the defaults were added");
}
