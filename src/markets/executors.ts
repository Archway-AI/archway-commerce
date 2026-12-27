// What each market action does when governance lets it run (src/governance/executors.ts hands this file the one-transaction write wrapper).
// Each executor reads its plain-JSON parameters and checks them again with the parsers the routes use, so a stored request cannot carry what the
// route would have refused.
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { WriteError, object } from "../admin/input.ts";
import { createMarket, deleteMarket, parseExchangeRate, parseMarketInput, parsePrices, parsePriceUpdate, parseVariantIds, removeMarketPrices, setExchangeRate, setMarketPrices, setProductPrices, updateMarket } from "./admin.ts";
import { parseMarketCatalogInput, setMarketCatalog } from "./catalog.ts";
import { refreshRates } from "./rates.ts";
import type { RatesPort } from "./rates.ts";
import { setBackupRegion } from "./backup.ts";
import { currencyOf } from "./admin.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;
const priceVersion = (p: Params) => p.graphqlDigest ? { expectedVersion: version(p) } : undefined;

export function marketExecutors(write: Write, rates?: RatesPort): Executors {
  const executors: Executors = {
    "cm.market.create": write(201, (tx, org, p) => createMarket(tx, org, parseMarketInput(body(p), true), !!p.graphqlDigest)),
    "cm.market.backup_region_update": write(200, (tx, org, p) => setBackupRegion(tx, org, {
      id: p.id === null ? null : text(p, "id"), expectedVersion: version(p), countryCode: text(p, "countryCode"), regionVersion: p.regionVersion as number,
    })),
    "cm.market.update": write(200, (tx, org, p) => updateMarket(tx, org, text(p, "id"), version(p), parseMarketInput(body(p), false), !!p.graphqlDigest)),
    "cm.market.delete": write(200, (tx, org, p) => deleteMarket(tx, org, text(p, "id"), version(p))),
    "cm.market.set_prices": write(200, async (tx, org, p) => {
      const input = body(p);
      const currency = currencyOf(p.currency, "currency");
      if (p.graphqlDigest && input.pricesToDeleteByProductIds !== undefined) {
        return setProductPrices(tx, org, text(p, "id"), input, currency, version(p), text(p, "variantDigest"));
      }
      if (p.graphqlDigest && input.pricesToAdd !== undefined) {
        const { prices, variantIds } = parsePriceUpdate(input, currency);
        return setMarketPrices(tx, org, text(p, "id"), prices, currency, { expectedVersion: version(p), variantIds });
      }
      return setMarketPrices(tx, org, text(p, "id"), parsePrices(input.prices, currency), currency, priceVersion(p));
    }),
    "cm.market.remove_prices": write(200, (tx, org, p) => removeMarketPrices(tx, org, text(p, "id"), parseVariantIds(body(p).variantIds), priceVersion(p))),
    "cm.market.set_catalog": write(200, (tx, org, p) => setMarketCatalog(tx, org, text(p, "id"), parseMarketCatalogInput(body(p)))),
    "cm.exchange_rate.set": write(200, (tx, org, p) => {
      const input = body(p);
      const { rate, source } = parseExchangeRate({ rate: input.rate, source: input.source }, "exchangeRate");
      return setExchangeRate(tx, org, currencyOf(input.quoteCurrency, "quoteCurrency"), rate, source);
    }),
  };
  // The refresh needs a rates source. Without one the action has no executor, so asking for it is refused before anything is stored.
  if (rates) {
    executors["cm.exchange_rate.refresh"] = async ({ db, orgId }) => {
      const outcome = await refreshRates(db, rates, orgId, { force: true });
      if (outcome.skipped === "source failed") throw new WriteError(502, `The rates source did not answer: ${outcome.error}`);
      return { status: 200, body: { refresh: outcome, userErrors: [] } };
    };
  }
  return executors;
}
