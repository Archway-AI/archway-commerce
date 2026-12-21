// Gives the demo shop (CAD, from Canada) two markets, so the Storefront comparison can run with a country that is not the shop's own.
// Usage: DATABASE_URL=postgres://... node scripts/seed-markets.ts
//   Canada          primary market, CAD (the shop's currency).
//   United Kingdom  GBP, converts at 0.58 and puts prices on .99, prices include tax.
// A country in no market (the United States, which the recorded fixtures use) buys in the primary market, so the recorded replay is unchanged.
// Idempotent: a market that exists is left as it is. This is fixture setup, not an admin write: the admin API makes a market through governance.
import { createDb } from "../src/db/client.ts";
import { markets, marketCountries, exchangeRates } from "../src/db/schema.ts";
import { and, eq } from "drizzle-orm";

const ORG_ID = "00000000-0000-4000-8000-000000000001"; // the demo org scripts/seed-mockshop.ts makes
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:5432/commerce_mkt)");
const { db, pool } = createDb(url, 2);

const MARKETS = [
  { id: "0190a000-0000-7000-8000-00000000c001", legacyId: 1n, handle: "canada", name: "Canada", isPrimary: true, currency: "CAD", country: "CA", rounding: "none" as const, taxInclusive: false },
  { id: "0190a000-0000-7000-8000-00000000c002", legacyId: 2n, handle: "united-kingdom", name: "United Kingdom", isPrimary: false, currency: "GBP", country: "GB", rounding: "ends_99" as const, taxInclusive: true },
];

let made = 0;
for (const m of MARKETS) {
  const [have] = await db.select({ id: markets.id }).from(markets).where(and(eq(markets.orgId, ORG_ID), eq(markets.handle, m.handle)));
  if (have) continue;
  await db.insert(markets).values({ orgId: ORG_ID, id: m.id, legacyId: m.legacyId, handle: m.handle, name: m.name, isPrimary: m.isPrimary, currency: m.currency, rounding: m.rounding, taxInclusive: m.taxInclusive });
  await db.insert(marketCountries).values({ orgId: ORG_ID, country: m.country, marketId: m.id });
  made++;
}
const [rate] = await db.select({ id: exchangeRates.id }).from(exchangeRates).where(and(eq(exchangeRates.orgId, ORG_ID), eq(exchangeRates.quoteCurrency, "GBP")));
if (!rate) await db.insert(exchangeRates).values({ orgId: ORG_ID, id: "0190a000-0000-7000-8000-00000000d001", baseCurrency: "CAD", quoteCurrency: "GBP", rate: "0.5800000000", source: "seed-markets", fetchedAt: new Date() });
console.log(`markets: ${made} added, ${MARKETS.length - made} already there`);
await pool.end();
