// The catalogue the events captures were recorded with, and the symbolic names they refer to (conformance/events/run.ts). seed-engine.ts loads it into an engine.
// Every handle is prefixed `ev-` so the seeded data never collides with the sample data a new store ships with.

export type Variant = { options: string[]; price: string; compareAt?: string; stock: number; sku: string };
export type Product = {
  handle: string; title: string; vendor: string; productType: string; tags: string[]; description: string; image: string;
  optionNames: string[]; optionValues: string[][]; variants: Variant[];
  metafields?: Record<string, string>; features?: string[]; related?: string[]; swatch?: string; collections: string[];
  sellingPlans?: boolean;
};

const grid = (sizes: string[], colours: string[], price: (s: string) => string, opts: { compareAt?: (s: string, c: string) => string | undefined; stock?: (s: string, c: string) => number; sku: string }): Variant[] =>
  colours.flatMap((c) => sizes.map((s) => ({
    options: [s, c], price: price(s), compareAt: opts.compareAt?.(s, c), stock: opts.stock?.(s, c) ?? 12, sku: `${opts.sku}-${s}-${c}`.toUpperCase().replaceAll(" ", ""),
  })));

export const PRODUCTS: Product[] = [
  { handle: "ev-classic-tee", title: "Events Classic Tee", vendor: "Archway Apparel", productType: "T-Shirt", tags: ["events-seed", "tee", "cotton", "new"], image: "men-t-shirt",
    description: "A soft cotton tee in two colours.", optionNames: ["Size", "Color"], optionValues: [["S", "M", "L"], ["Black", "Sand"]], collections: ["ev-new-arrivals", "ev-menswear"],
    variants: grid(["S", "M", "L"], ["Black", "Sand"], () => "28.00", { sku: "tee", compareAt: (s, c) => (c === "Sand" ? "35.00" : undefined), stock: (s, c) => (s === "L" && c === "Sand" ? 0 : 12) }),
    metafields: { material: "100% organic cotton" }, features: ["Pre-washed", "Relaxed fit"], related: ["ev-pullover-hoodie", "ev-wool-beanie"], swatch: "black" },
  { handle: "ev-pullover-hoodie", title: "Events Pullover Hoodie", vendor: "Archway Apparel", productType: "Hoodie", tags: ["events-seed", "hoodie", "fleece", "sale"], image: "hoodie",
    description: "A heavyweight fleece pullover.", optionNames: ["Size", "Color"], optionValues: [["S", "M", "L", "XL"], ["Olive", "Black"]], collections: ["ev-new-arrivals", "ev-menswear"],
    variants: grid(["S", "M", "L", "XL"], ["Olive", "Black"], () => "68.00", { sku: "hood", compareAt: () => "85.00", stock: (s, c) => (s === "XL" ? 0 : 8) }),
    metafields: { material: "80% cotton, 20% recycled polyester" }, features: ["Brushed fleece", "Kangaroo pocket", "Ribbed cuffs"], related: ["ev-classic-tee", "ev-trail-shorts"], swatch: "olive" },
  { handle: "ev-linen-shirt", title: "Events Linen Shirt", vendor: "Northline", productType: "Shirt", tags: ["events-seed", "shirt", "linen"], image: "workout-shirt",
    description: "A breathable linen shirt.", optionNames: ["Size", "Color"], optionValues: [["S", "M", "L"], ["Sand", "White"]], collections: ["ev-menswear"],
    variants: grid(["S", "M", "L"], ["Sand", "White"], () => "74.00", { sku: "linen" }), metafields: { material: "100% linen" }, features: ["Button front"], related: ["ev-trail-shorts"], swatch: "sand" },
  { handle: "ev-trail-shorts", title: "Events Trail Shorts", vendor: "Northline", productType: "Shorts", tags: ["events-seed", "shorts", "summer"], image: "shorts",
    description: "Quick-dry shorts for the trail.", optionNames: ["Size"], optionValues: [["S", "M", "L"]], collections: ["ev-menswear"],
    variants: ["S", "M", "L"].map((s) => ({ options: [s], price: "42.00", stock: 15, sku: `SHORTS-${s}` })), metafields: { material: "Recycled nylon" }, features: ["Quick-dry", "Zip pocket"] },
  { handle: "ev-wool-beanie", title: "Events Wool Beanie", vendor: "Harbor & Co", productType: "Accessories", tags: ["events-seed", "beanie", "wool", "new"], image: "beanie",
    description: "A warm merino beanie.", optionNames: ["Color"], optionValues: [["Black", "Olive", "Sand"]], collections: ["ev-new-arrivals", "ev-accessories"],
    variants: ["Black", "Olive", "Sand"].map((c) => ({ options: [c], price: "22.00", stock: 30, sku: `BEANIE-${c}`.toUpperCase() })), metafields: { material: "Merino wool" }, features: ["One size"], related: ["ev-classic-tee"], swatch: "black" },
  { handle: "ev-canvas-tote", title: "Events Canvas Tote", vendor: "Harbor & Co", productType: "Bags", tags: ["events-seed", "bag", "canvas"], image: "frontpack",
    description: "A sturdy canvas tote with no options.", optionNames: [], optionValues: [], collections: ["ev-accessories"],
    variants: [{ options: [], price: "30.00", stock: 40, sku: "TOTE-1" }], metafields: { material: "12oz canvas" }, features: ["Inside pocket"] },
  { handle: "ev-leather-belt", title: "Events Leather Belt", vendor: "Harbor & Co", productType: "Accessories", tags: ["events-seed", "belt", "leather"], image: "slides",
    description: "A full-grain leather belt.", optionNames: ["Size"], optionValues: [["S", "M", "L"]], collections: ["ev-accessories"],
    variants: ["S", "M", "L"].map((s) => ({ options: [s], price: "48.00", stock: 5, sku: `BELT-${s}` })), metafields: { material: "Full-grain leather" } },
  { handle: "ev-sunglasses", title: "Events Sunglasses", vendor: "Northline", productType: "Eyewear", tags: ["events-seed", "sunglasses", "summer"], image: "black-sunnies",
    description: "Polarised sunglasses. Sold out.", optionNames: ["Color"], optionValues: [["Black", "Tortoise"]], collections: ["ev-accessories"],
    variants: ["Black", "Tortoise"].map((c) => ({ options: [c], price: "95.00", stock: 0, sku: `SUN-${c}`.toUpperCase() })), metafields: { material: "Acetate" }, features: ["Polarised"] },
  { handle: "ev-running-socks", title: "Events Running Socks", vendor: "Harbor & Co", productType: "Socks", tags: ["events-seed", "socks", "sale"], image: "gray-runners",
    description: "Cushioned running socks.", optionNames: ["Size"], optionValues: [["S", "M", "L"]], collections: [],
    variants: ["S", "M", "L"].map((s) => ({ options: [s], price: "14.00", compareAt: "18.00", stock: 50, sku: `SOCKS-${s}` })), metafields: { material: "Merino blend" } },
  { handle: "ev-water-bottle", title: "Events Water Bottle", vendor: "Harbor & Co", productType: "Home", tags: ["events-seed", "bottle", "steel", "subscription"], image: "canvas-sneakers",
    description: "An insulated steel bottle you can subscribe to refills for.", optionNames: [], optionValues: [], collections: [], sellingPlans: true,
    variants: [{ options: [], price: "24.00", stock: 60, sku: "BOTTLE-1" }], metafields: { material: "Stainless steel" }, features: ["Keeps cold 24h"] },
  { handle: "ev-coffee-beans", title: "Events Coffee Beans", vendor: "Archway Roasters", productType: "Pantry", tags: ["events-seed", "coffee", "subscription", "new"], image: "leggings",
    description: "Single-origin beans, roasted weekly.", optionNames: ["Size"], optionValues: [["250g", "1kg"]], collections: ["ev-new-arrivals"], sellingPlans: true,
    variants: [{ options: ["250g"], price: "16.00", stock: 100, sku: "COFFEE-250" }, { options: ["1kg"], price: "52.00", compareAt: "60.00", stock: 100, sku: "COFFEE-1KG" }], metafields: { material: "Arabica" }, features: ["Whole bean"] },
  { handle: "ev-limited-poster", title: "Events Limited Poster", vendor: "Archway Apparel", productType: "Art", tags: ["events-seed", "poster", "sale"], image: "women-t-shirt",
    description: "A numbered print. Sold out.", optionNames: [], optionValues: [], collections: [],
    variants: [{ options: [], price: "60.00", compareAt: "80.00", stock: 0, sku: "POSTER-1" }], metafields: { material: "Archival paper" } },
];

export const COLLECTIONS = {
  manual: [
    { handle: "ev-new-arrivals", title: "Events New Arrivals", description: "The newest products." },
    { handle: "ev-accessories", title: "Events Accessories", description: "Small things." },
    { handle: "ev-menswear", title: "Events Menswear", description: "Tops and bottoms." },
  ],
  smart: [{ handle: "ev-sale-items", title: "Events Sale Items", description: "Every product tagged sale.", tag: "sale" }],
};

export const SWATCHES = [
  { handle: "black", name: "Black", color: "#111111" },
  { handle: "sand", name: "Sand", color: "#d8c6a5" },
  { handle: "olive", name: "Olive", color: "#6b705c" },
];

export const CODES = { discount: "EVENTS10", automaticTitle: "Events automatic 15% off sale items" };
export const SELLING_PLAN_GROUP = "Events Subscribe & save";
