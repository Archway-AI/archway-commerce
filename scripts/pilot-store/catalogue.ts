// The pilot store's catalogue as Shopify's product CSV: 60 products (16 core catalogue items with synthetic Archway defaults, or overlaid from
// ARCHWAY_ORACLE_DIR recordings when provided, plus 44 generated items). Pure: no network, no database; the same input gives the same bytes,
// which is what lets the build run twice and change nothing. Images come from the image mapping, or are placeholders without one (scripts/lib/cloudinary-map.ts).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listConformanceFixtures } from "../../conformance/lib/oracle.ts";
import { loadMapping, placeholderImageUrl } from "../lib/cloudinary-map.ts";

const FIXTURES = new URL("../../conformance/fixtures/", import.meta.url);
export const CSV_HEADERS = [
  "Handle", "Title", "Body (HTML)", "Vendor", "Product Category", "Type", "Tags", "Published", "Option1 Name", "Option1 Value", "Option2 Name", "Option2 Value",
  "Variant SKU", "Variant Grams", "Variant Inventory Tracker", "Variant Inventory Qty", "Variant Inventory Policy", "Variant Price", "Variant Compare At Price",
  "Variant Requires Shipping", "Variant Taxable", "Variant Barcode", "Image Src", "Image Position", "Image Alt Text", "Gift Card", "SEO Title", "SEO Description", "Status",
  "Material (product.metafields.custom.material)", "Care (product.metafields.custom.care)", "Origin (product.metafields.custom.origin)",
] as const;

/** Shopify taxonomy ids (categories.en.txt, release v2026-11) the pilot store files its products under. */
export const CATEGORY = {
  tee: "aa-1-1-2-2", hoodie: "aa-1-1-7-2", sweatshirt: "aa-1-1-7-4", sweatpants: "aa-1-1-1-4", shorts: "aa-1-1-1-3", leggings: "aa-1-1-1-2", jacket: "aa-1-1-8-2",
  sneakers: "aa-8-8", sunglasses: "aa-2-27", beanie: "aa-2-17-2", hat: "aa-2-17", socks: "aa-1-18", scarf: "aa-2-26", belt: "aa-2-6", watch: "aa-6-11",
  backpack: "lb-1", tote: "lb-13", mug: "hg-11-10-5-5", candle: "hg-3-40-2", bottle: "hg-11-3-11", giftcard: "gc",
} as const;
export type CategoryKey = keyof typeof CATEGORY;

type Recorded = { handle: string; title: string; vendor: string; description: string; options: { name: string; values: string[] }[]; price: number };

/** Every product the Storefront recordings show with its options, merged across the recordings that mention it. */
export function readRecordings(dir: URL = FIXTURES): Map<string, Recorded> {
  const found = new Map<string, any>();
  const walk = (o: any): void => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== "object") return;
    if (typeof o.handle === "string" && typeof o.title === "string" && typeof o.vendor === "string" && Array.isArray(o.options)) {
      const cur = found.get(o.handle) ?? {};
      for (const [k, v] of Object.entries(o)) if (!(k in cur) || cur[k] == null) cur[k] = v;
      found.set(o.handle, cur);
    }
    Object.values(o).forEach(walk);
  };
  for (const { fullPath } of listConformanceFixtures(fileURLToPath(dir), "conformance/fixtures")) {
    walk(JSON.parse(readFileSync(fullPath, "utf8")));
  }
  return new Map([...found].map(([handle, p]) => [handle, {
    handle, title: p.title, vendor: p.vendor, description: p.description ?? "",
    options: p.options.map((o: any) => ({ name: o.name, values: o.optionValues.map((v: any) => v.name) })), price: Number(p.priceRange?.minVariantPrice?.amount ?? 0),
  }]));
}

type Spec = {
  handle: string; title: string; type: string; vendor: string; price: number; category: CategoryKey; tags: string[]; image: string; description: string;
  options: { name: string; values: string[] }[]; sale?: boolean; grams: number; material: string; care: string; origin: string;
  status?: "active" | "draft"; preorder?: boolean; soldOut?: boolean; giftCard?: boolean;
};

const SIZES3 = ["Small", "Medium", "Large"];
const COLORS3 = ["Ocean", "Green", "Red"];
const SHOE_SIZES = ["7", "8", "9", "10"];
const care = { cotton: "Machine wash cold, tumble dry low.", knit: "Hand wash cold, dry flat.", leather: "Wipe clean with a damp cloth.", none: "Wipe clean." };

/** Synthetic Archway-owned defaults for the 16 core pilot store handles when no external oracle recordings are supplied. */
const CORE_DEFAULTS: Record<string, Recorded> = {
  "men-t-shirt": { handle: "men-t-shirt", title: "Men's Classic Tee", vendor: "Archway Goods", description: "Soft everyday organic cotton crewneck tee.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 32 },
  "women-t-shirt": { handle: "women-t-shirt", title: "Women's Classic Tee", vendor: "Archway Goods", description: "Relaxed organic cotton tee built for daily wear.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 32 },
  "men-crewneck": { handle: "men-crewneck", title: "Men's Fleece Crewneck", vendor: "Archway Goods", description: "Midweight cotton fleece crewneck sweatshirt.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 68 },
  "women-crewneck": { handle: "women-crewneck", title: "Women's Fleece Crewneck", vendor: "Archway Goods", description: "Brushed cotton fleece crewneck with ribbed trim.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 68 },
  sweatpants: { handle: "sweatpants", title: "Everyday Sweatpants", vendor: "Archway Goods", description: "Tapered cotton fleece sweatpants with side pockets.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 74 },
  shorts: { handle: "shorts", title: "Active Shorts", vendor: "Archway Goods", description: "Lightweight quick-dry shorts for training and travel.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 44 },
  leggings: { handle: "leggings", title: "Studio Leggings", vendor: "Archway Goods", description: "High-rise stretch leggings in a breathable nylon blend.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 64 },
  "workout-shirt": { handle: "workout-shirt", title: "Performance Training Shirt", vendor: "Archway Goods", description: "Breathable moisture-wicking training shirt.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 38 },
  "half-zip": { handle: "half-zip", title: "Brushed Half-Zip Pullover", vendor: "Archway Goods", description: "Structured cotton half-zip pullover for cool mornings.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 82 },
  hoodie: { handle: "hoodie", title: "Heavyweight Hoodie", vendor: "Archway Goods", description: "Lofty cotton fleece pullover hoodie with kangaroo pocket.", options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: COLORS3 }], price: 90 },
  "high-top-sneakers": { handle: "high-top-sneakers", title: "High-Top Canvas Sneakers", vendor: "Archway Goods", description: "Classic canvas high-top sneakers with vulcanized rubber soles.", options: [{ name: "Size", values: SHOE_SIZES }], price: 88 },
  "white-leather-sneakers": { handle: "white-leather-sneakers", title: "White Leather Sneakers", vendor: "Archway Goods", description: "Low-profile leather court sneakers with cushioned footbeds.", options: [{ name: "Size", values: SHOE_SIZES }], price: 118 },
  "gray-leather-sneakers": { handle: "gray-leather-sneakers", title: "Gray Leather Sneakers", vendor: "Archway Goods", description: "Minimal gray leather sneakers finished for everyday wear.", options: [{ name: "Size", values: SHOE_SIZES }], price: 118 },
  "gray-runners": { handle: "gray-runners", title: "Gray Mesh Runners", vendor: "Archway Goods", description: "Breathable mesh running shoes with responsive foam soles.", options: [{ name: "Size", values: SHOE_SIZES }], price: 105 },
  "canvas-sneakers": { handle: "canvas-sneakers", title: "Low-Top Canvas Sneakers", vendor: "Archway Goods", description: "Everyday low-top canvas sneakers with durable foxing tape.", options: [{ name: "Size", values: SHOE_SIZES }], price: 76 },
  "black-sunnies": { handle: "black-sunnies", title: "Black Sunnies", vendor: "Archway Goods", description: "Polarized UV400 sunglasses in recycled black acetate.", options: [{ name: "Title", values: ["Default Title"] }], price: 55 },
};

/** The 16 core products the pilot store keeps, and their merchandising metadata. */
const RECORDED: Record<string, Partial<Spec> & { type: string; category: CategoryKey; grams: number; material: string; care: string; tags: string[] }> = {
  "men-t-shirt": { type: "Shirts", category: "tee", grams: 180, material: "Organic cotton", care: care.cotton, tags: ["mens", "tees", "bestseller"], sale: true },
  "women-t-shirt": { type: "Shirts", category: "tee", grams: 170, material: "Organic cotton", care: care.cotton, tags: ["womens", "tees"] },
  "men-crewneck": { type: "Sweatshirts", category: "sweatshirt", grams: 420, material: "Cotton fleece", care: care.cotton, tags: ["mens", "sweatshirts"] },
  "women-crewneck": { type: "Sweatshirts", category: "sweatshirt", grams: 400, material: "Cotton fleece", care: care.cotton, tags: ["womens", "sweatshirts"] },
  sweatpants: { type: "Pants", category: "sweatpants", grams: 450, material: "Cotton fleece", care: care.cotton, tags: ["unisex", "pants", "bestseller"] },
  shorts: { type: "Shorts", category: "shorts", grams: 220, material: "Recycled polyester", care: care.cotton, tags: ["unisex", "summer"], sale: true },
  leggings: { type: "Pants", category: "leggings", grams: 200, material: "Nylon blend", care: care.cotton, tags: ["womens", "active"] },
  "workout-shirt": { type: "Shirts", category: "tee", grams: 150, material: "Recycled polyester", care: care.cotton, tags: ["active", "tees"] },
  "half-zip": { type: "Sweatshirts", category: "sweatshirt", grams: 480, material: "Brushed cotton", care: care.cotton, tags: ["unisex", "sweatshirts", "new"] },
  hoodie: { type: "Sweatshirts", category: "hoodie", grams: 520, material: "Cotton fleece", care: care.cotton, tags: ["unisex", "hoodies", "bestseller"] },
  "high-top-sneakers": { type: "Shoes", category: "sneakers", grams: 900, material: "Canvas and rubber", care: care.none, tags: ["shoes", "sneakers"] },
  "white-leather-sneakers": { type: "Shoes", category: "sneakers", grams: 950, material: "Leather", care: care.leather, tags: ["shoes", "sneakers", "bestseller"] },
  "gray-leather-sneakers": { type: "Shoes", category: "sneakers", grams: 950, material: "Leather", care: care.leather, tags: ["shoes", "sneakers"], sale: true },
  "gray-runners": { type: "Shoes", category: "sneakers", grams: 700, material: "Mesh", care: care.none, tags: ["shoes", "running"] },
  "canvas-sneakers": { type: "Shoes", category: "sneakers", grams: 800, material: "Canvas and rubber", care: care.none, tags: ["shoes", "sneakers", "bestseller"] },
  "black-sunnies": { type: "Accessories", category: "sunglasses", grams: 40, material: "Recycled acetate", care: care.none, tags: ["accessories", "sunglasses"] },
};

/** The products the recordings do not hold, but whose pictures are in the image list; plus products made up for the pilot. `image` is the handle whose pictures it uses. */
const G = (handle: string, title: string, type: string, price: number, category: CategoryKey, image: string, extra: Partial<Spec> = {}): Spec => ({
  handle, title, type, vendor: extra.vendor ?? "Archway Goods", price, category, tags: extra.tags ?? [type.toLowerCase()], image, description: extra.description ?? `${title}: made for everyday wear.`,
  options: extra.options ?? [{ name: "Size", values: SIZES3 }], grams: extra.grams ?? 300, material: extra.material ?? "Cotton", care: extra.care ?? care.cotton, origin: extra.origin ?? "Portugal", ...extra,
});
const ONE = [{ name: "Title", values: ["Default Title"] }];
const COLOR3 = [{ name: "Color", values: ["Black", "Sand", "Moss"] }];
const GENERATED: Spec[] = [
  G("beanie", "Ribbed Beanie", "Accessories", 28, "beanie", "beanie", { options: COLOR3, tags: ["accessories", "winter", "new"], material: "Merino wool", care: care.knit, grams: 90 }),
  G("clear-sunnies", "Clear Sunnies", "Accessories", 55, "sunglasses", "clear-sunnies", { options: ONE, tags: ["accessories", "sunglasses"], material: "Recycled acetate", care: care.none, grams: 40, sale: true }),
  G("frontpack", "Frontpack", "Bags", 85, "backpack", "frontpack", { options: COLOR3, tags: ["bags", "travel"], material: "Recycled nylon", care: care.none, grams: 600 }),
  G("light-puffer", "Light Puffer Jacket", "Outerwear", 160, "jacket", "light-puffer", { options: [{ name: "Size", values: SIZES3 }], tags: ["outerwear", "winter"], material: "Recycled nylon", care: care.none, grams: 650 }),
  G("puffer", "Puffer Jacket", "Outerwear", 220, "jacket", "puffer", { tags: ["outerwear", "winter", "bestseller"], material: "Recycled nylon", care: care.none, grams: 900 }),
  G("puffer-jacket", "Puffer Jacket Long", "Outerwear", 260, "jacket", "puffer-jacket", { tags: ["outerwear", "winter"], material: "Recycled nylon", care: care.none, grams: 1100, preorder: true }),
  G("slides", "Pool Slides", "Shoes", 35, "sneakers", "slides", { options: [{ name: "Size", values: SHOE_SIZES }], tags: ["shoes", "summer"], material: "EVA foam", care: care.none, grams: 350 }),
  // Made up for the pilot, using the pictures of the closest recorded product.
  G("trail-hoodie", "Trail Hoodie", "Sweatshirts", 95, "hoodie", "hoodie", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Moss", "Sand"] }], tags: ["unisex", "hoodies", "new"], grams: 500 }),
  G("slub-tee", "Slub Tee", "Shirts", 32, "tee", "men-t-shirt", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Sand", "Black"] }], tags: ["mens", "tees"], grams: 170, sale: true }),
  G("pocket-tee", "Pocket Tee", "Shirts", 36, "tee", "women-t-shirt", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["White", "Ocean"] }], tags: ["womens", "tees"], grams: 175 }),
  G("long-sleeve-tee", "Long Sleeve Tee", "Shirts", 44, "tee", "men-t-shirt", { tags: ["mens", "tees"], grams: 220 }),
  G("henley", "Henley", "Shirts", 54, "tee", "men-t-shirt", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Oat", "Navy"] }], tags: ["mens", "tees", "new"], grams: 240 }),
  G("fleece-pullover", "Fleece Pullover", "Sweatshirts", 88, "sweatshirt", "men-crewneck", { tags: ["unisex", "sweatshirts", "winter"], material: "Recycled fleece", grams: 520 }),
  G("zip-hoodie", "Zip Hoodie", "Sweatshirts", 98, "hoodie", "hoodie", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Black", "Ocean"] }], tags: ["unisex", "hoodies"], grams: 560 }),
  G("terry-crew", "Terry Crewneck", "Sweatshirts", 78, "sweatshirt", "women-crewneck", { tags: ["womens", "sweatshirts"], grams: 450 }),
  G("jogger", "Everyday Jogger", "Pants", 68, "sweatpants", "sweatpants", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Black", "Gray"] }], tags: ["unisex", "pants"], grams: 430, sale: true }),
  G("track-pants", "Track Pants", "Pants", 72, "sweatpants", "sweatpants", { tags: ["unisex", "pants"], grams: 400 }),
  G("run-shorts", "Run Shorts", "Shorts", 38, "shorts", "shorts", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Black", "Ocean"] }], tags: ["active", "summer"], material: "Recycled polyester", grams: 160 }),
  G("sport-bra", "Sport Bra", "Shirts", 42, "tee", "workout-shirt", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Black", "Red"] }], tags: ["womens", "active"], material: "Nylon blend", grams: 110 }),
  G("tank", "Training Tank", "Shirts", 30, "tee", "workout-shirt", { tags: ["active", "tees"], material: "Recycled polyester", grams: 120 }),
  G("court-sneakers", "Court Sneakers", "Shoes", 110, "sneakers", "white-leather-sneakers", { options: [{ name: "Size", values: SHOE_SIZES }], tags: ["shoes", "sneakers"], material: "Leather", care: care.leather, grams: 900, origin: "Italy" }),
  G("trail-runners", "Trail Runners", "Shoes", 130, "sneakers", "gray-runners", { options: [{ name: "Size", values: SHOE_SIZES }], tags: ["shoes", "running", "new"], material: "Mesh", care: care.none, grams: 720, soldOut: true }),
  G("slip-ons", "Canvas Slip-Ons", "Shoes", 60, "sneakers", "canvas-sneakers", { options: [{ name: "Size", values: SHOE_SIZES }, { name: "Color", values: ["Black", "Sand"] }], tags: ["shoes"], material: "Canvas", care: care.none, grams: 600 }),
  G("aviators", "Aviator Sunnies", "Accessories", 62, "sunglasses", "black-sunnies", { options: ONE, tags: ["accessories", "sunglasses"], material: "Steel", care: care.none, grams: 35 }),
  G("canvas-tote", "Canvas Tote", "Bags", 24, "tote", "frontpack", { options: ONE, tags: ["bags"], material: "Organic cotton canvas", grams: 250 }),
  G("daypack", "Daypack", "Bags", 98, "backpack", "frontpack", { options: COLOR3, tags: ["bags", "travel"], material: "Recycled nylon", care: care.none, grams: 750 }),
  G("wool-scarf", "Wool Scarf", "Accessories", 48, "scarf", "beanie", { options: COLOR3, tags: ["accessories", "winter"], material: "Merino wool", care: care.knit, grams: 180 }),
  G("bucket-hat", "Bucket Hat", "Accessories", 34, "hat", "beanie", { options: [{ name: "Size", values: ["S/M", "L/XL"] }], tags: ["accessories", "summer"], grams: 90 }),
  G("crew-socks", "Crew Socks (3 pack)", "Accessories", 22, "socks", "beanie", { options: [{ name: "Size", values: ["S/M", "L/XL"] }], tags: ["accessories"], grams: 120 }),
  G("leather-belt", "Leather Belt", "Accessories", 52, "belt", "white-leather-sneakers", { options: [{ name: "Size", values: ["S", "M", "L"] }], tags: ["accessories"], material: "Leather", care: care.leather, grams: 200 }),
  G("field-watch", "Field Watch", "Accessories", 145, "watch", "black-sunnies", { options: ONE, tags: ["accessories", "gifts"], material: "Steel", care: care.none, grams: 120, origin: "Japan" }),
  G("ceramic-mug", "Ceramic Mug", "Home", 18, "mug", "frontpack", { options: [{ name: "Color", values: ["White", "Slate"] }], tags: ["home", "gifts"], material: "Stoneware", care: "Dishwasher safe.", grams: 380 }),
  G("steel-bottle", "Steel Bottle", "Home", 30, "bottle", "frontpack", { options: [{ name: "Size", values: ["500 ml", "750 ml"] }], tags: ["home", "gifts"], material: "Stainless steel", care: "Hand wash.", grams: 300 }),
  G("soy-candle", "Soy Candle", "Home", 26, "candle", "beanie", { options: [{ name: "Scent", values: ["Cedar", "Citrus"] }], tags: ["home", "gifts"], material: "Soy wax", care: "Trim the wick to 5 mm.", grams: 340 }),
  G("rain-shell", "Rain Shell", "Outerwear", 120, "jacket", "light-puffer", { tags: ["outerwear", "rain"], material: "Recycled nylon", care: care.none, grams: 400 }),
  G("cargo-shorts", "Cargo Shorts", "Shorts", 58, "shorts", "shorts", { options: [{ name: "Size", values: SIZES3 }, { name: "Color", values: ["Sand", "Moss"] }], tags: ["mens", "summer"], grams: 320 }),
  G("linen-shirt", "Linen Shirt", "Shirts", 76, "tee", "men-t-shirt", { tags: ["mens", "shirts", "summer"], material: "Linen", grams: 260, origin: "Lithuania" }),
  G("quarter-zip", "Quarter Zip", "Sweatshirts", 84, "sweatshirt", "half-zip", { tags: ["unisex", "sweatshirts"], grams: 470 }),
  G("wide-leg-pants", "Wide Leg Pants", "Pants", 82, "sweatpants", "sweatpants", { tags: ["womens", "pants"], grams: 480 }),
  G("windbreaker", "Windbreaker", "Outerwear", 105, "jacket", "puffer", { tags: ["outerwear", "spring"], material: "Recycled nylon", care: care.none, grams: 380, sale: true }),
  G("gym-bag", "Gym Bag", "Bags", 70, "backpack", "frontpack", { options: ONE, tags: ["bags", "active"], material: "Recycled nylon", care: care.none, grams: 650 }),
  G("ankle-socks", "Ankle Socks (3 pack)", "Accessories", 18, "socks", "beanie", { options: [{ name: "Size", values: ["S/M", "L/XL"] }], tags: ["accessories"], grams: 90 }),
  G("sample-set", "Archway Sample Tee (coming soon)", "Shirts", 40, "tee", "men-t-shirt", { tags: ["mens", "tees"], status: "draft", grams: 170 }),
  G("gift-card", "Archway Gift Card", "Gift Cards", 25, "giftcard", "frontpack", {
    options: [{ name: "Denomination", values: ["$25", "$50", "$100"] }], tags: ["gift-card", "gifts"], material: "Digital", care: "None.", grams: 0, giftCard: true,
    description: "A digital gift card. The code is emailed after payment.",
  }),
];

const DENOMINATION_PRICE: Record<string, number> = { "$25": 25, "$50": 50, "$100": 100 };
const PRICE_BY_COLOR = (price: number) => price;
const hash = (s: string) => createHash("sha256").update(s).digest().readUInt32BE(0);
const money = (n: number) => n.toFixed(2);
const skuName = (handle: string) => handle.toUpperCase().replace(/[^A-Z0-9]/g, "");
const html = (s: string) => `<p>${s.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`;

/** The pictures of one product handle, in the order of their ids, as the URLs the database stores: the mapping's, else three placeholders. */
export function imagesOf(handle: string): string[] {
  const mapped = Object.values(loadMapping().images).filter((i) => i.kind === "product-image" && i.assetFolder.endsWith(`/products/${handle}`))
    .sort((a, b) => a.publicId.localeCompare(b.publicId)).map((i) => i.deliveryUrl);
  return mapped.length ? mapped : [1, 2, 3].map((n) => placeholderImageUrl("products", `${handle}-${n}`));
}

export function products(recordings: Map<string, Recorded> = readRecordings()): Spec[] {
  const out: Spec[] = [];
  for (const [handle, extra] of Object.entries(RECORDED)) {
    const rec = recordings.get(handle) ?? CORE_DEFAULTS[handle];
    if (!rec) throw new Error(`missing core product metadata for ${handle}`);
    // The recordings' colour list is five long; the pilot keeps the first three so that a product has at most nine variants.
    const options = rec.options.map((o) => ({ name: o.name, values: o.name === "Color" ? ["Ocean", "Green", "Red"].filter((v) => o.values.includes(v)) : o.name === "Size" && /^\d+$/.test(o.values[0]) ? o.values.slice(0, 4) : o.values.slice(0, 3) }));
    // One recorded price is a placeholder (1000.0): a recorded price outside 5.00 to 400.00 is replaced.
    const price = rec.price >= 5 && rec.price <= 400 ? rec.price : 100;
    out.push({ handle, title: rec.title, vendor: rec.vendor, price, image: handle, description: rec.description || `${rec.title}.`, options, origin: "Portugal", ...extra });
  }
  out.push(...GENERATED);
  return out;
}


/** Rows of the CSV for one product: the first row has the product, every row has a variant, and the picture rows come after the variants. */
function rowsOf(p: Spec): Record<string, string>[] {
  const images = imagesOf(p.image).slice(0, 3);
  const cart = p.options.reduce<string[][]>((acc, o) => acc.flatMap((c) => o.values.map((v) => [...c, v])), [[]]);
  const rows: Record<string, string>[] = [];
  cart.forEach((combo, i) => {
    const key = `${p.handle}:${combo.join("/")}`;
    const h = hash(key);
    const price = p.giftCard ? DENOMINATION_PRICE[combo[0]] : PRICE_BY_COLOR(p.price);
    const qty = p.soldOut ? 0 : p.giftCard ? 1000 : 4 + (h % 57);
    const row: Record<string, string> = {
      Handle: p.handle,
      "Option1 Name": p.options[0].name, "Option1 Value": combo[0] ?? "", "Option2 Name": p.options[1]?.name ?? "", "Option2 Value": combo[1] ?? "",
      "Variant SKU": `PS-${skuName(p.handle)}-${String(i + 1).padStart(2, "0")}`, "Variant Grams": String(p.grams), "Variant Inventory Tracker": p.giftCard ? "" : "shopify",
      "Variant Inventory Qty": p.giftCard ? "" : String(qty), "Variant Inventory Policy": p.preorder ? "continue" : "deny",
      "Variant Price": money(price), "Variant Compare At Price": p.sale ? money(Math.round(price * 1.25)) : "",
      "Variant Requires Shipping": p.giftCard ? "false" : "true", "Variant Taxable": p.giftCard ? "false" : "true", "Variant Barcode": String(4_710_000_000_000 + (h % 1_000_000_000)),
    };
    if (i === 0) {
      Object.assign(row, {
        Title: p.title, "Body (HTML)": html(p.description), Vendor: p.vendor, "Product Category": p.category, Type: p.type, Tags: p.tags.join(", "), Published: p.status === "draft" ? "false" : "true",
        "Gift Card": p.giftCard ? "true" : "false", "SEO Title": `${p.title} | Archway Pilot Store`, "SEO Description": p.description.slice(0, 150), Status: p.status ?? "active",
        "Material (product.metafields.custom.material)": p.material, "Care (product.metafields.custom.care)": p.care, "Origin (product.metafields.custom.origin)": p.origin,
      });
    }
    if (images[i]) Object.assign(row, { "Image Src": images[i], "Image Position": String(i + 1), "Image Alt Text": `${p.title}, view ${i + 1}` });
    rows.push(row);
  });
  // Pictures beyond the number of variants go on rows of their own, as Shopify exports them.
  for (let i = cart.length; i < images.length; i++) rows.push({ Handle: p.handle, "Image Src": images[i], "Image Position": String(i + 1), "Image Alt Text": `${p.title}, view ${i + 1}` });
  return rows;
}

const cell = (v: string | undefined) => { const s = v ?? ""; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

/** The whole catalogue as one CSV text. */
export function productsCsv(specs: Spec[] = products()): string {
  const lines = [CSV_HEADERS.join(",")];
  for (const p of specs) for (const r of rowsOf(p)) lines.push(CSV_HEADERS.map((h) => cell(r[h])).join(","));
  return `${lines.join("\n")}\n`;
}

/** The category (taxonomy id) of each product handle, which the Shopify CSV cannot carry into Archway (its category ids are Archway's own). */
export const categoryOf = (specs: Spec[] = products()): Map<string, string> => new Map(specs.map((p) => [p.handle, CATEGORY[p.category]]));
