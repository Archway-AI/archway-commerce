import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { derivedLegacyId } from "../admin-graphql/gids.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { markets, outbox, shops } from "../db/schema.ts";
import { assignedMarket, fallbackMarket, readMarkets, type Market } from "./store.ts";

const field = ["region", "countryCode"];
const unavailable = () => new UserError(400, "Choose a country in an active market.", { field, code: "REGION_NOT_FOUND" });
const stale = () => new UserError(409, "The backup region or its market changed. Read the current settings before retrying.", {
  field, code: "MARKET_UPDATE_CONCURRENT_MODIFICATION",
});

export function effectiveBackup(list: Market[], home: string) {
  const market = fallbackMarket(list.filter(m => m.enabled));
  return market?.backupCountry ?? market?.countries[0] ?? home;
}

export async function planBackupRegion(db: Queryable, orgId: string, code: unknown, version?: number) {
  if (typeof code !== "string" || !/^[A-Z]{2}$/.test(code)) throw unavailable();
  const [shop] = await db.select({ country: shops.country, version: shops.backupRegionVersion }).from(shops).where(eq(shops.orgId, orgId));
  const active = (await readMarkets(db, orgId)).filter(m => m.enabled);
  const market = assignedMarket(active, code);
  if (!shop || (!market && (code !== shop.country.trim() || active.some(m => m.countries.length)))) throw unavailable();
  // Preserve the submitted version in the request digest. Only fresh writes compare it under the shop lock.
  return { id: market?.id ?? null, expectedVersion: market?.version ?? 0, regionVersion: version ?? shop.version, countryCode: code };
}

type BackupPlan = Awaited<ReturnType<typeof planBackupRegion>>;

async function notify(tx: Tx, orgId: string, code: string) {
  const id = derivedLegacyId(`${orgId}:${code}`);
  await tx.insert(outbox).values({
    id: randomUUIDv7(), orgId, topic: "markets_backup_region/update",
    payload: { admin_graphql_api_id: `gid://shopify/MarketRegion/${id}`, code },
  });
}

export async function setBackupRegion(tx: Tx, orgId: string, plan: BackupPlan) {
  // A market edit locks its market before changing the shop's fallback. Keep that order on approval.
  if (plan.id !== null) {
    const [target] = await tx.select({ version: markets.version, enabled: markets.enabled }).from(markets)
      .where(and(eq(markets.orgId, orgId), eq(markets.id, plan.id))).for("share");
    if (!target || target.version !== plan.expectedVersion || !target.enabled) throw stale();
  }
  const [shop] = await tx.select({ country: shops.country, backupRegion: shops.backupRegion, backupRegionVersion: shops.backupRegionVersion }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  if (!shop || shop.backupRegionVersion !== plan.regionVersion) throw stale();
  const list = await readMarkets(tx, orgId);
  const code = plan.countryCode;
  if (plan.id === null) {
    if (code !== shop.country.trim() || list.some(m => m.enabled && m.countries.length)) throw stale();
    return { countryCode: code, version: shop.backupRegionVersion };
  }
  if (!/^[A-Z]{2}$/.test(code) || assignedMarket(list, code)?.id !== plan.id) throw unavailable();
  const previous = effectiveBackup(list, shop.country.trim());
  if ((shop.backupRegion?.trim() ?? shop.country.trim()) === code) return { countryCode: code, version: shop.backupRegionVersion };
  const [changed] = await tx.update(shops).set({
    backupRegion: code, backupRegionVersion: sql`${shops.backupRegionVersion} + 1`,
  }).where(eq(shops.orgId, orgId)).returning({ version: shops.backupRegionVersion });
  if (code !== previous) await notify(tx, orgId, code);
  return { countryCode: code, version: changed.version };
}

// Serialize changes to active assignments with settings writes. Even an implicit backup can move.
export async function trackBackupRegion(tx: Tx, orgId: string) {
  const [shop] = await tx.select({ country: shops.country, backupRegion: shops.backupRegion }).from(shops)
    .where(eq(shops.orgId, orgId)).for("no key update");
  const home = shop.country.trim();
  const previous = effectiveBackup(await readMarkets(tx, orgId), home);
  return async () => {
    const list = await readMarkets(tx, orgId);
    const active = list.filter(m => m.enabled);
    const lostSelection = shop.backupRegion && !assignedMarket(active, shop.backupRegion);
    const code = lostSelection && assignedMarket(active, home) ? home : effectiveBackup(list, home);
    if (code === previous && !lostSelection) return;
    await tx.update(shops).set({
      backupRegion: lostSelection ? null : shop.backupRegion,
      backupRegionVersion: sql`${shops.backupRegionVersion} + 1`,
    }).where(eq(shops.orgId, orgId));
    if (code !== previous) await notify(tx, orgId, code);
  };
}
