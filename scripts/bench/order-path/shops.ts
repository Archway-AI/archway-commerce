// The 50 shops of the order-path bench, shared by setup.ts and run.ts. 50,000 SKUs in all: shop 0 is the large one (12,505 products x 2 variants =
// 25,010 SKUs), shops 1..49 have 255 products x 2 variants (510 SKUs each, 24,990 in all). Shops 1, 11, 21, 31 and 41 have titles, vendors and types in
// Cyrillic, Greek and Japanese/Chinese script (scripts/catalog-bench/seed.ts --non-ascii).
import { seededOrgId, seededToken } from "../../catalog-bench/seed.ts";

export const SHOP_COUNT = 50;
export const VARIANTS_PER_PRODUCT = 2;
export const LARGE_PRODUCTS = 12_505;
export const SMALL_PRODUCTS = 255;

export type BenchShop = { n: number; orgId: string; token: string; products: number; collections: number; nonAscii: boolean };

export const SHOPS: BenchShop[] = Array.from({ length: SHOP_COUNT }, (_, n) => ({
  n, orgId: seededOrgId(n), token: seededToken(n),
  products: n === 0 ? LARGE_PRODUCTS : SMALL_PRODUCTS, collections: n === 0 ? 20 : 4, nonAscii: n % 10 === 1,
}));

export const TOTAL_SKUS = SHOPS.reduce((sum, s) => sum + s.products * VARIANTS_PER_PRODUCT, 0);

/** Words the seeded titles contain, for catalog search: Latin shops use the first list, non-Latin shops the second. */
export const LATIN_TERMS = ["canvas", "linen", "wool", "classic", "studio", "field", "harbor", "summit", "ember", "north", "atlas", "cedar"];
export const NON_LATIN_TERMS = ["Футболка", "Рубашка", "Свитер", "Ζακέτα", "Παντελόνι", "シャツ", "帽子", "外套"];
