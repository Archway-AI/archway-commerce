// What each pricing action does when governance lets it run (src/governance/executors.ts hands this file the same one-transaction write wrapper
// the catalog executors use). Each executor reads its plain-JSON parameters and validates them again with the parsers the planners in
// pricing-routes.ts used, so a stored request cannot carry what the route would have refused.
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { object } from "./input.ts";
import {
  bulkDiscounts, createDiscount, createRate, createScheduledPrice, createZone, deleteDiscount, deleteRate, deleteScheduledPrice, deleteZone, setTaxMode,
  updateDiscount, updateRate, updateScheduledPrice, updateZone,
} from "./pricing.ts";
import { discountInput, rateInput, scheduledPriceInput, taxModeInput, zoneInput } from "./pricing-input.ts";
import { addRedeemCodes, codeIdsInput, codesInput, deleteRedeemCodes } from "./redeem-codes.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;

export function pricingExecutors(write: Write): Executors {
  const versioned = { allow: ["expectedVersion"] as const };
  return {
    "cm.discount.create": write(201, (tx, org, p) => createDiscount(tx, org, discountInput(body(p)))),
    "cm.discount.bulk": write(200, (tx, org, p) => bulkDiscounts(tx, org, body(p))),
    "cm.discount.update": write(200, (tx, org, p) => updateDiscount(tx, org, text(p, "id"), version(p), discountInput(body(p), versioned))),
    "cm.discount.delete": write(200, (tx, org, p) => deleteDiscount(tx, org, text(p, "id"), version(p))),
    "cm.discount.redeem_codes_add": write(201, (tx, org, p) => addRedeemCodes(tx, org, text(p, "id"), codesInput(p.codes))),
    "cm.discount.redeem_codes_delete": write(200, (tx, org, p) => deleteRedeemCodes(tx, org, text(p, "id"), codeIdsInput(p.ids))),

    "cm.shipping_zone.create": write(201, (tx, org, p) => createZone(tx, org, zoneInput(body(p)))),
    "cm.shipping_zone.update": write(200, (tx, org, p) => updateZone(tx, org, text(p, "id"), version(p), zoneInput(body(p), versioned))),
    "cm.shipping_zone.delete": write(200, (tx, org, p) => deleteZone(tx, org, text(p, "id"), version(p))),

    "cm.shipping_rate.create": write(201, (tx, org, p) => createRate(tx, org, (p.zoneId ?? null) as string | null, rateInput(body(p)))),
    "cm.shipping_rate.update": write(200, (tx, org, p) => updateRate(tx, org, text(p, "id"), version(p), rateInput(body(p), versioned))),
    "cm.shipping_rate.delete": write(200, (tx, org, p) => deleteRate(tx, org, text(p, "id"), version(p))),

    "cm.scheduled_price.create": write(201, (tx, org, p) => createScheduledPrice(tx, org, text(p, "variantId"), scheduledPriceInput(body(p)), p.fromMinor as number)),
    "cm.scheduled_price.update": write(200, (tx, org, p) => updateScheduledPrice(tx, org, text(p, "id"), version(p), scheduledPriceInput(body(p), versioned), p.fromMinor as number)),
    "cm.scheduled_price.delete": write(200, (tx, org, p) => deleteScheduledPrice(tx, org, text(p, "id"), version(p), p.fromMinor as number)),

    "cm.tax.set_mode": write(200, (tx, org, p) => setTaxMode(tx, org, taxModeInput(body(p)).mode)),
  };
}
