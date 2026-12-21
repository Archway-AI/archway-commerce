// Settings > Checkout and Settings > Customer accounts: what a merchant chose, one row per shop in cm__checkout_settings and
// cm__customer_account_settings (db/0490_settings_set1.sql). A shop with no row reads the column defaults, which are what the engine did before
// these settings existed. Each save is one governed action (cm.checkout.settings_update, cm.customer_account.settings_update) and queues one
// `shop/update` event naming what changed. Shopify has no Admin API for the checkout settings, so the names are Archway's; the values are Shopify's
// where Shopify has the option (Shop.customerAccounts is DISABLED, OPTIONAL or REQUIRED).
import { prepared, projection } from "../db/prepared.ts";
import { eq, sql } from "drizzle-orm";
import { randomUUIDv7 } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Hono } from "hono";
import { requireVersion } from "../admin/catalog.ts";
import { UserError, WriteError, object, readers } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import { isCountryCode } from "../customer/zones.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { checkoutSettings, customerAccountSettings, outbox, shops } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";

// ---- one shape for both: a table of the settings, each with its allowed values -------------------------------------------------------------

type CheckoutRow = typeof checkoutSettings.$inferSelect;
type SettingValue = string | boolean | string[] | CheckoutRow["orderActions"];
type Patch = Record<string, SettingValue>;
type Spec = (value: unknown, field: string) => SettingValue;

function readerOf(specs: Record<string, Spec>) {
  /** Reads a request body. A name that is not a setting, or a value that is not allowed, is a 400 naming the field; `expectedVersion` is the version the caller read. */
  return (body: Record<string, unknown>): { patch: Patch; expectedVersion?: number } => {
    const patch: Patch = {};
    let expectedVersion: number | undefined;
    for (const [key, value] of Object.entries(body)) {
      if (key === "expectedVersion") {
        if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 2_147_483_647) throw new UserError(400, "expectedVersion must be the version you read", { field: key });
        expectedVersion = value as number;
        continue;
      }
      const spec = Object.hasOwn(specs, key) ? specs[key] : undefined;
      if (!spec) throw new UserError(400, `${key} is not a setting that can be changed (${Object.keys(specs).join(", ")})`, { field: key });
      patch[key] = spec(value, key);
    }
    if (!Object.keys(patch).length) throw new WriteError(400, `Nothing to change: give ${Object.keys(specs).join(", ")}`);
    return { patch, expectedVersion };
  };
}

// ---- checkout -------------------------------------------------------------------------------------------------------------------------------

function marketingLabel(value: unknown, field: string) {
  const label = readers.nonempty(value, field).trim();
  if (/[<>\u0000-\u001f\u007f\u2028\u2029]/.test(label) || [...label].length > 280) {
    throw new UserError(400, "Use one line of plain text, up to 280 characters", { field });
  }
  return label;
}

function preselectCountries(value: unknown, field: string) {
  if (!Array.isArray(value) || value.length > 256) throw new UserError(400, "Give a list of at most 256 country codes", { field });
  const codes = readers.list((code, path) => {
    if (typeof code !== "string" || !isCountryCode(code)) throw new UserError(400, "Use a two-letter country code", { field: path });
    return code;
  })(value, field);
  return [...new Set(codes)].sort();
}

const fieldRequirement = readers.oneOf("DONT_INCLUDE", "OPTIONAL", "REQUIRED");
export const CHECKOUT_SPECS = {
  shippingPhone: fieldRequirement,
  autoFulfill: readers.oneOf("NONE", "GIFT_CARDS", "ALL"),
  autoArchive: readers.bool,
  contactMethod: readers.oneOf("EMAIL", "PHONE_OR_EMAIL"),
  fullNameRequirement: readers.oneOf("LAST_ONLY", "FIRST_AND_LAST"),
  companyField: fieldRequirement,
  addressLine2Field: fieldRequirement,
  emailMarketingPreselectCountries: preselectCountries,
  emailMarketingLabel: marketingLabel,
  smsMarketingMode: readers.oneOf("DONT_SHOW", "CHECKOUT_ONLY"),
  smsMarketingLabel: marketingLabel,
  tippingEnabled: readers.bool,
  orderActions: (value, field) => readers.fields(object(value, field), {
    buyAgain: readers.bool, return: readers.bool, cancel: readers.bool,
  }, { prefix: field }),
  addToCartLimitEnabled: readers.bool,
} satisfies Record<string, Spec>;

export type CheckoutSettings = Pick<CheckoutRow, keyof typeof CHECKOUT_SPECS | "version">;
export type ShippingPhone = CheckoutSettings["shippingPhone"];

export const checkoutDefaults: CheckoutSettings = {
  shippingPhone: "DONT_INCLUDE", autoFulfill: "NONE", autoArchive: false, version: 1,
  contactMethod: "EMAIL", fullNameRequirement: "FIRST_AND_LAST", companyField: "DONT_INCLUDE", addressLine2Field: "OPTIONAL",
  emailMarketingPreselectCountries: [], emailMarketingLabel: "Email me with news and offers",
  smsMarketingMode: "DONT_SHOW", smsMarketingLabel: "Text me with news and offers", tippingEnabled: false,
  orderActions: { buyAgain: false, return: false, cancel: false }, addToCartLimitEnabled: true,
};

const keys = Object.keys(checkoutDefaults) as (keyof CheckoutSettings)[];
/** The columns of Settings > Checkout, for a caller that reads them inside a statement of its own (packed-rows.ts). */
export const checkoutColumns = Object.fromEntries(keys.map((key) => [key, checkoutSettings[key]])) as Pick<typeof checkoutSettings, keyof CheckoutSettings>;

const settingsResult = projection(checkoutColumns);
const checkoutByShop = prepared<[orgId: string], CheckoutSettings>("checkout_settings_by_shop", sql`
  select ${settingsResult.columns} from ${checkoutSettings} where org_id = $1`, settingsResult);

export async function readCheckoutSettings(db: Queryable, orgId: string): Promise<CheckoutSettings> {
  const [row] = await checkoutByShop(db, orgId);
  return row ?? checkoutDefaults;
}

export const checkoutSettingsInput = readerOf(CHECKOUT_SPECS);

// ---- customer accounts ----------------------------------------------------------------------------------------------------------------------

export const ACCOUNT_SPECS = { customerAccounts: readers.oneOf("DISABLED", "OPTIONAL", "REQUIRED") };

export type AccountSettings = { customerAccounts: "DISABLED" | "OPTIONAL" | "REQUIRED"; version: number };
export const accountDefaults: AccountSettings = { customerAccounts: "OPTIONAL", version: 1 };

export async function readAccountSettings(db: Queryable, orgId: string): Promise<AccountSettings> {
  const [row] = await db.select({ customerAccounts: customerAccountSettings.accounts, version: customerAccountSettings.version })
    .from(customerAccountSettings).where(eq(customerAccountSettings.orgId, orgId));
  return row ?? accountDefaults;
}

export const accountSettingsInput = readerOf(ACCOUNT_SPECS);

/** What the page shows beside the choice. The engine has the new customer accounts only, and one way to sign in: a code sent by email. */
export const accountView = (s: AccountSettings) => ({
  ...s, customerAccountsVersion: "NEW_CUSTOMER_ACCOUNTS" as const, signInMethods: ["EMAIL_CODE"] as const, loginRequiredAtCheckout: s.customerAccounts === "REQUIRED",
});

// ---- writes ---------------------------------------------------------------------------------------------------------------------------------

/** Serialises saves of one shop's settings (the shop row is the lock), checks the version the caller read, and writes what differs. */
async function save<T extends { version: number }>(
  tx: Tx, orgId: string, input: { patch: Patch; expectedVersion?: number }, area: "checkout" | "customerAccounts", order: readonly string[],
  read: (tx: Tx) => Promise<T>, write: (tx: Tx, patch: Patch, version: number) => Promise<void>,
) {
  const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  if (!shop) throw new WriteError(404, "Shop not found");
  const current = await read(tx);
  if (input.expectedVersion !== undefined) requireVersion(input.expectedVersion, current.version);
  const changed = order.filter((k) => k in input.patch).filter((k) => !isDeepStrictEqual((current as Record<string, unknown>)[k], input.patch[k]));
  if (!changed.length) return { ...current, unchanged: true };
  await write(tx, Object.fromEntries(changed.map((k) => [k, input.patch[k]])), current.version + 1);
  const after = await read(tx);
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/update", payload: { changed: changed.map((k) => `${area}.${k}`), [area]: after, version: after.version } });
  return { ...after, unchanged: false };
}

export const saveCheckoutSettings = (tx: Tx, orgId: string, body: Record<string, unknown>) =>
  save(tx, orgId, checkoutSettingsInput(body), "checkout", Object.keys(CHECKOUT_SPECS), (t) => readCheckoutSettings(t, orgId), async (t, patch, version) => {
    await t.insert(checkoutSettings).values({ orgId, ...patch, version, updatedAt: new Date() })
      .onConflictDoUpdate({ target: checkoutSettings.orgId, set: { ...patch, version, updatedAt: new Date() } });
  });

export const saveAccountSettings = (tx: Tx, orgId: string, body: Record<string, unknown>) =>
  save(tx, orgId, accountSettingsInput(body), "customerAccounts", Object.keys(ACCOUNT_SPECS), (t) => readAccountSettings(t, orgId), async (t, patch, version) => {
    const accounts = patch.customerAccounts as AccountSettings["customerAccounts"];
    await t.insert(customerAccountSettings).values({ orgId, accounts, version, updatedAt: new Date() })
      .onConflictDoUpdate({ target: customerAccountSettings.orgId, set: { accounts, version, updatedAt: new Date() } });
  }).then((r) => ({ ...accountView(r), unchanged: r.unchanged }));

export const preferenceExecutors = (write: Write): Executors => ({
  "cm.checkout.settings_update": write(200, (tx, org, p: Params) => saveCheckoutSettings(tx, org, object(p.body ?? {}, "body"))),
  "cm.customer_account.settings_update": write(200, (tx, org, p: Params) => saveAccountSettings(tx, org, object(p.body ?? {}, "body"))),
});

// ---- routes ---------------------------------------------------------------------------------------------------------------------------------

export function registerPreferenceRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read } = kit;
  app.get(`${org}/checkout-settings`, read((db, orgId) => readCheckoutSettings(db, orgId)));
  app.patch(`${org}/checkout-settings`, write("cm.checkout.settings_update", async (_orgId, body) => { checkoutSettingsInput(body); return { body }; }));
  app.get(`${org}/customer-account/settings`, read(async (db, orgId) => accountView(await readAccountSettings(db, orgId))));
  app.patch(`${org}/customer-account/settings`, write("cm.customer_account.settings_update", async (_orgId, body) => { accountSettingsInput(body); return { body }; }));
}
