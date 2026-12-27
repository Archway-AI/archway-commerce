import { isDeepStrictEqual } from "node:util";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { carts, checkouts, inventoryReservations, landedCostAccounts, landedCostOperations, landedCostQuotes, locations, variants } from "../db/schema.ts";
import type { OrderRow } from "../checkout/orders.ts";
import { CheckoutRefused } from "../checkout/refusal.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { currentShopSettings } from "../shop/settings.ts";
import { paymentsFor } from "../shop/payments.ts";
import { sumMinor } from "../money/money.ts";
import { digest, identity } from "./operations.ts";
import { getLandedCostPort } from "./provider.ts";
import { assertRequoteAllowedOnFrozenCheckout, computeLandedCostOrderTotal, landedCostFingerprint, landedCostLineSnapshot,
  landedCostModeAtPrepare, landedCostQuoteUsable, type Incoterm, type LandedCostPort, type LandedCostQuoteInput } from "./port.ts";

type Checkout = typeof checkouts.$inferSelect;
type QuoteCheckout = Pick<Checkout, "orgId" | "id" | "lines" | "currency" | "shopCurrency" | "shippingOptions" | "giftDeliveryAddress" |
  "subtotalMinor" | "discountMinor" | "shippingMinor" | "tipMinor" | "totalMinor" | "landedCostMode">;
type Account = typeof landedCostAccounts.$inferSelect;
type Quote = typeof landedCostQuotes.$inferSelect;
type Snapshot = { lines: unknown; shipFromCountry: string; fingerprint: string; shippingOptionId: string | null };
const call = { timeoutMs: 2500, retries: 0 as const };
const unavailable = () => new CheckoutRefused("landed_cost_unavailable", "Duties and import taxes could not be confirmed. Start a new checkout.");
const checkoutKey = (orgId: string, id: string) => and(eq(checkouts.orgId, orgId), eq(checkouts.id, id));

async function accountFor(tx: Tx, orgId: string, id: string | null) {
  if (!id) throw unavailable();
  const [account] = await tx.select().from(landedCostAccounts).where(and(eq(landedCostAccounts.orgId, orgId), eq(landedCostAccounts.id, id),
    eq(landedCostAccounts.active, true), isNull(landedCostAccounts.retiredAt)));
  if (!account) throw unavailable();
  return account;
}

async function origin(tx: Tx, { orgId, id }: QuoteCheckout, planned?: { id: string }[]) {
  const held = planned ?? await tx.selectDistinct({ id: inventoryReservations.locationId }).from(inventoryReservations)
    .where(and(eq(inventoryReservations.orgId, orgId), eq(inventoryReservations.checkoutId, id)));
  const rows = await tx.select({ address: locations.address }).from(locations).where(and(eq(locations.orgId, orgId),
    held.length ? inArray(locations.id, held.map(r => r.id)) : eq(locations.isDefault, true), eq(locations.active, true)));
  const countries = new Set(rows.map(({ address }) => (address.countryCode ?? address.country_code ?? address.country)?.trim().toUpperCase()));
  const [country] = countries;
  if (countries.size !== 1 || !country || !/^[A-Z]{2}$/.test(country)) return null;
  return country;
}

function completeAddress(address: Checkout["giftDeliveryAddress"]) {
  return address?.countryCode && address.address1 && address.city ? address : null;
}

function request(c: QuoteCheckout, shipFromCountry: string, incoterm: Incoterm, address = completeAddress(c.giftDeliveryAddress)): LandedCostQuoteInput {
  if (!address) throw unavailable();
  return {
    scope: c.id, key: `quote:${randomUUIDv7()}`, currency: c.currency, shipFromCountry, incoterm,
    destination: { country: address.countryCode, region: address.provinceCode ?? null, postalCode: address.zip ?? null },
    shippingMinor: c.shippingMinor ?? 0n, discountMinor: c.discountMinor,
    lines: (c.lines as SnapshotLine[]).filter(l => l.requiresShipping).map(l => ({
      lineId: l.lineId, variantId: l.variantId, quantity: l.quantity, description: l.productTitle, unitValueMinor: BigInt(l.unitMinor),
      countryOfOrigin: l.countryOfOrigin ?? null, hsCode: l.hsCode ?? null, weightGrams: l.weightGrams ?? null,
    })),
  };
}

const circuits = new Map<string, { failures: number[]; until: number }>();
const circuitOpen = (orgId: string, accountId: string) => (circuits.get(`${orgId}:${accountId}`)?.until ?? 0) > Date.now();

async function fetchQuote(db: Db, c: QuoteCheckout, account: Account, input: LandedCostQuoteInput, port?: LandedCostPort) {
  const result = await (async () => {
    const client = port ?? await getLandedCostPort(db, c.orgId, account.live, account.accountRef);
    if (client.id !== account.landedCostProvider || client.live !== account.live || client.accountRef !== account.accountRef) return null;
    return client.quote(input, call);
  })().catch(() => null);
  const q = result?.ok ? result.value : null;
  if (!q?.quoteId || !q.expiresAt || !(Date.parse(q.expiresAt) > Date.now()) || q.incoterm !== input.incoterm || q.currency !== c.currency) {
    return null;
  }
  return { ...q, quoteId: q.quoteId, expiresAt: new Date(q.expiresAt) };
}

async function quote(tx: Tx, c: QuoteCheckout, account: Account, input: LandedCostQuoteInput, port?: LandedCostPort) {
  const route = { orgId: c.orgId, landedCostAccountId: account.id, landedCostProvider: account.landedCostProvider };
  const fingerprint = landedCostFingerprint(input);
  const key = and(eq(landedCostOperations.orgId, c.orgId), eq(landedCostOperations.landedCostAccountId, account.id),
    eq(landedCostOperations.operationKey, input.key));
  if (circuitOpen(c.orgId, account.id)) return null;
  await tx.insert(landedCostOperations).values({ ...route, operationKey: input.key, operation: "quote", state: "prepared", requestDigest: fingerprint });
  await tx.update(landedCostOperations).set({ state: "sent" }).where(key);
  const circuitKey = `${c.orgId}:${account.id}`;
  const circuit = circuits.get(circuitKey);
  const q = await fetchQuote(tx, c, account, input, port);
  if (!q) {
    const now = Date.now();
    const failures = [...(circuit?.failures ?? []).filter(at => at > now - 60_000), now];
    circuits.set(circuitKey, { failures, until: failures.length >= 5 ? now + 30_000 : 0 });
    await tx.update(landedCostOperations).set({ state: "refused", lastErrorCode: "landed_cost_unavailable" }).where(key);
    return null;
  }
  circuits.delete(circuitKey);
  await tx.update(landedCostOperations).set({ state: "confirmed", remoteId: q.quoteId }).where(key);
  const lineDuties = Object.fromEntries(Object.entries(q.lineDuties).map(([id, d]) => [id, {
    dutyMinor: String(d.dutyMinor), importTaxMinor: String(d.importTaxMinor),
  }]));
  const [row] = await tx.insert(landedCostQuotes).values({
    ...route, id: randomUUIDv7(), checkoutId: c.id, remoteQuoteId: q.quoteId, incoterm: q.incoterm, currency: q.currency,
    dutyMinor: q.dutyMinor, importTaxMinor: q.importTaxMinor, customsFeeMinor: q.customsFeeMinor, guaranteed: q.guaranteed,
    expiresAt: q.expiresAt, lineSnapshot: { shipFromCountry: input.shipFromCountry, fingerprint, lines: landedCostLineSnapshot(input.lines),
      shippingOptionId: c.shippingOptions?.options[0]?.id ?? null, lineDuties },
  }).returning();
  return row;
}

export const landedMinor = (q: Pick<Quote, "dutyMinor" | "importTaxMinor" | "customsFeeMinor">) => sumMinor([q.dutyMinor, q.importTaxMinor, q.customsFeeMinor]);

function ddpPrice(c: QuoteCheckout, q: Pick<Quote, "dutyMinor" | "importTaxMinor" | "customsFeeMinor" | "expiresAt">) {
  const totalMinor = sumMinor([c.tipMinor, computeLandedCostOrderTotal({ ...q, subtotalMinor: c.subtotalMinor, discountMinor: c.discountMinor,
    shippingMinor: c.shippingMinor ?? 0n, taxMinor: 0n })]);
  if (c.landedCostMode === "ddp" && c.totalMinor !== totalMinor) throw unavailable();
  return { landedCostMode: "ddp" as const, dutyMinor: q.dutyMinor, importTaxMinor: q.importTaxMinor, customsFeeMinor: q.customsFeeMinor, landedCostMinor: landedMinor(q), landedCostExpiresAt: q.expiresAt, lines: c.lines as SnapshotLine[], totalMinor };
}

async function bind(tx: Tx, c: QuoteCheckout, q: Quote) {
  const price = ddpPrice(c, q);
  await tx.update(checkouts).set({
    landedCostProvider: q.landedCostProvider, landedCostAccountId: q.landedCostAccountId, landedCostMode: "ddp", landedCostQuoteId: q.id,
    dutyMinor: q.dutyMinor, importTaxMinor: q.importTaxMinor, customsFeeMinor: q.customsFeeMinor,
    taxProvider: null, taxAccountId: null, taxMode: "none", taxMinor: 0n, totalMinor: price.totalMinor,
    lines: c.lines, shippingOptions: c.shippingOptions, giftDeliveryAddress: c.giftDeliveryAddress,
  }).where(checkoutKey(c.orgId, c.id));
  return price;
}

async function landedCostSnapshot(tx: Tx, c: QuoteCheckout, accountId: string, shopCountry: string, address: Checkout["giftDeliveryAddress"], planned?: { id: string }[]) {
  const { orgId } = c;
  const country = address?.countryCode ?? c.shippingOptions?.destination.country;
  if (!country) return null;
  const from = await origin(tx, c, planned);
  if (country === (from ?? shopCountry)) return null;
  const account = await accountFor(tx, orgId, accountId);
  const settings = (await currentShopSettings(tx, orgId)).landedCost;
  const ddp = !settings.ddpCountries || settings.ddpCountries.includes(country);
  if (!ddp && settings.nonDdpPolicy === "refuse") throw unavailable();
  const lines = c.lines as SnapshotLine[];
  const customs = await tx.select({ id: variants.id, hsCode: variants.hsCode, countryHsCodes: variants.countryHsCodes, countryOfOrigin: variants.countryOfOrigin, weightGrams: variants.weightGrams })
    .from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, lines.map(l => l.variantId))));
  const byVariant = new Map(customs.map(v => [v.id, v]));
  c.lines = lines.map(l => {
    const data = byVariant.get(l.variantId);
    return { ...l, hsCode: data?.countryHsCodes[country.toUpperCase()] ?? data?.hsCode, countryOfOrigin: data?.countryOfOrigin, weightGrams: data?.weightGrams };
  });
  c.giftDeliveryAddress = address;
  if (!planned && c.shippingOptions) c.shippingOptions.options = c.shippingOptions.options.slice(0, 1);
  const converted = c.shopCurrency !== null && c.shopCurrency.trim().toUpperCase() !== c.currency.trim().toUpperCase();
  const needsQuote = ddp ? !converted : settings.nonDdpPolicy === "dap_estimate";
  const destination = planned && address?.countryCode ? address : completeAddress(address);
  const input = needsQuote && from && destination ? request(c, from, ddp ? "DDP" : "DAP", destination) : null;
  return { c, account, ddp, settings, input };
}

type SnapshotRequest = Awaited<ReturnType<typeof landedCostSnapshot>>;

async function checkRegistrations({ c: { orgId }, ddp, input }: NonNullable<SnapshotRequest>) {
  if (ddp && input) {
    const registrations = paymentsFor(orgId).taxRegistrations;
    if (registrations) {
      const active = await registrations.listRegistrations({ status: "active" }, call).catch(() => null);
      if (!active || active.hasMore || active.registrations.some(r => r.country === input.destination.country)) throw unavailable();
    }
  }
}

export async function previewLandedCost(tx: Tx, c: QuoteCheckout, accountId: string, shopCountry: string, planned: { id: string }[]) {
  const snapshot = await landedCostSnapshot(tx, c, accountId, shopCountry, c.giftDeliveryAddress, planned);
  return async (db: Db) => {
    if (!snapshot) return { landedCostMode: null };
    await checkRegistrations(snapshot);
    const { account, ddp, settings, input } = snapshot;
    const q = input && !circuitOpen(c.orgId, account.id) ? await fetchQuote(db, c, account, input) : null;
    if (ddp && q) return ddpPrice(c, q);
    if (ddp && landedCostModeAtPrepare("failed", settings.failMode) === "refuse") throw unavailable();
    return { landedCostMode: "dap" as const, landedCostEstimateMinor: q ? landedMinor(q) : undefined };
  };
}

export async function prepareLandedCost(tx: Tx, orgId: string, id: string, accountId: string, shopCountry: string, address: Checkout["giftDeliveryAddress"], port?: LandedCostPort) {
  const [c] = await tx.select().from(checkouts).where(checkoutKey(orgId, id)).for("update");
  const snapshot = await landedCostSnapshot(tx, c, accountId, shopCountry, address);
  if (!snapshot) return { landedCostMode: null };
  await checkRegistrations(snapshot);
  const { account, ddp, settings, input } = snapshot;
  const q = input ? await quote(tx, c, account, input, port) : null;
  if (ddp && q) return bind(tx, c, q);
  if (ddp && landedCostModeAtPrepare("failed", settings.failMode) === "refuse") throw unavailable();
  await tx.update(checkouts).set({ landedCostProvider: "zonos", landedCostAccountId: account.id, landedCostMode: "dap",
    landedCostQuoteId: q?.id ?? null, lines: c.lines }).where(checkoutKey(orgId, id));
  return { landedCostMode: "dap" as const, landedCostEstimateMinor: q ? landedMinor(q) : undefined };
}

async function sourceQuote(tx: Queryable, c: Checkout) {
  if (!c.landedCostQuoteId || !c.landedCostAccountId) throw unavailable();
  const [q] = await tx.select().from(landedCostQuotes).where(and(eq(landedCostQuotes.orgId, c.orgId), eq(landedCostQuotes.checkoutId, c.id),
    eq(landedCostQuotes.id, c.landedCostQuoteId), eq(landedCostQuotes.landedCostAccountId, c.landedCostAccountId), eq(landedCostQuotes.incoterm, "DDP")));
  if (!q) throw unavailable();
  return { q, snapshot: q.lineSnapshot as Snapshot };
}

export async function verifyPrePaymentLandedCost(tx: Tx, orgId: string, id: string, port?: LandedCostPort) {
  const [c] = await tx.select().from(checkouts).where(checkoutKey(orgId, id)).for("update");
  if (!c || c.status !== "open" || c.closeRequestedAt || c.expiresAt <= new Date()) throw unavailable();
  if (c.landedCostMode !== "ddp") return;
  const [cart] = await tx.select({ version: carts.version, status: carts.status }).from(carts)
    .where(and(eq(carts.orgId, orgId), eq(carts.id, c.cartId)));
  if (cart?.version !== c.cartVersion + 1 || cart.status !== "checking_out") throw unavailable();
  const { q, snapshot } = await sourceQuote(tx, c);
  const input = request(c, snapshot.shipFromCountry, "DDP");
  if (snapshot.shippingOptionId === c.shippingOptions?.options[0]?.id && q.expiresAt && landedCostQuoteUsable({
    quoteId: q.remoteQuoteId, expiresAt: q.expiresAt.toISOString(), fingerprint: snapshot.fingerprint,
  }, { fingerprint: landedCostFingerprint(input), now: Date.now() }).usable) return;
  const account = await accountFor(tx, orgId, c.landedCostAccountId);
  const fresh = await quote(tx, c, account, input, port);
  const { failMode } = (await currentShopSettings(tx, orgId)).landedCost;
  try {
    assertRequoteAllowedOnFrozenCheckout({ frozenMode: c.landedCostMode, requote: fresh ? "ok" : "failed", failMode });
  } catch { throw unavailable(); }
  if (!fresh) throw unavailable();
  await bind(tx, c, fresh);
}

export async function requoteOrder(tx: Tx, order: OrderRow, port: LandedCostPort) {
  if (!order.checkoutId || order.landedCostMode !== "ddp") throw unavailable();
  const [c] = await tx.select().from(checkouts).where(checkoutKey(order.orgId, order.checkoutId)).for("update");
  const { snapshot } = await sourceQuote(tx, c);
  const account = await accountFor(tx, order.orgId, order.landedCostAccountId);
  const q = await quote(tx, c, account, request(c, snapshot.shipFromCountry, "DDP"), port);
  if (!q) throw unavailable();
  return q;
}

export async function prepareLandedCostCommit(tx: Tx, order: OrderRow) {
  if (order.financialStatus === "authorized" || order.financialStatus === "voided") return;
  if (order.landedCostMode !== "ddp") return;
  if (!order.landedCostProvider || !order.landedCostAccountId || !order.landedCostQuoteId) throw unavailable();
  const operationKey = `commit:${order.id}:${order.landedCostQuoteId}`;
  await tx.insert(landedCostOperations).values({
    ...identity(order), operation: "commit", operationKey, state: "prepared", nextDueAt: new Date(), requestDigest: digest(operationKey),
  });
}

export async function validCaptureQuote(tx: Queryable, order: OrderRow, now: Date) {
  if (order.landedCostMode !== "ddp") return true;
  if (!order.checkoutId) return false;
  const [c] = await tx.select().from(checkouts).where(checkoutKey(order.orgId, order.checkoutId));
  if (!c || c.landedCostMode !== "ddp" || c.landedCostQuoteId !== order.landedCostQuoteId ||
    c.landedCostAccountId !== order.landedCostAccountId || c.totalMinor !== order.totalMinor || c.currency !== order.currency) return false;
  try {
    const { q, snapshot } = await sourceQuote(tx, c);
    if (!snapshot?.shipFromCountry) return false;
    const input = request(c, snapshot.shipFromCountry, "DDP");
    return isDeepStrictEqual(snapshot.lines, landedCostLineSnapshot(input.lines)) &&
      c.dutyMinor === order.dutyMinor && c.importTaxMinor === order.importTaxMinor && c.customsFeeMinor === order.customsFeeMinor &&
      q.currency === order.currency && q.landedCostProvider === order.landedCostProvider &&
      q.dutyMinor === order.dutyMinor && q.importTaxMinor === order.importTaxMinor && q.customsFeeMinor === order.customsFeeMinor &&
      snapshot.shippingOptionId === c.shippingOptions?.options[0]?.id && !!q.expiresAt && landedCostQuoteUsable({
        quoteId: q.remoteQuoteId, expiresAt: q.expiresAt.toISOString(), fingerprint: snapshot.fingerprint,
      }, { fingerprint: landedCostFingerprint(input), now: now.getTime() }).usable;
  } catch (error) {
    if (error instanceof CheckoutRefused) return false;
    throw error;
  }
}
