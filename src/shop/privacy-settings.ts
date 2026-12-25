import { eq } from "drizzle-orm";
import { randomUUIDv7 } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Hono } from "hono";
import { requireVersion } from "../admin/catalog.ts";
import { UserError, WriteError, object, readers } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { outbox, privacySettings, shops } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";

export const BANNER_POSITIONS = ["bottom_bar", "bottom_left", "bottom_right", "center_modal"] as const;
export const BANNER_THEMES = ["light", "dark", "custom"] as const;
export const PRIVACY_REGIONS = ["ALL", "EEA", "UK", "CH", "CA", "US_CA", "US_CO", "US_CT", "US_VA", "US_UT", "BR"] as const;

export type BannerPosition = (typeof BANNER_POSITIONS)[number];
export type BannerTheme = (typeof BANNER_THEMES)[number];

export type PrivacySettingsView = {
  bannerEnabled: boolean;
  bannerRegions: string[];
  bannerPosition: BannerPosition;
  bannerTheme: BannerTheme;
  bannerBgHex: string;
  bannerTextHex: string;
  bannerButtonHex: string;
  bannerHeading: string;
  bannerBody: string;
  bannerAcceptLabel: string;
  bannerDeclineLabel: string;
  bannerPreferencesLabel: string;
  optOutEnabled: boolean;
  optOutRegions: string[];
  optOutHeading: string;
  optOutBody: string;
  optOutPageSlug: string;
  checkoutEmailMarketingEnabled: boolean;
  version: number;
};

export const privacyDefaults: PrivacySettingsView = {
  bannerEnabled: false,
  bannerRegions: ["EEA", "UK"],
  bannerPosition: "bottom_bar",
  bannerTheme: "light",
  bannerBgHex: "#ffffff",
  bannerTextHex: "#111827",
  bannerButtonHex: "#111827",
  bannerHeading: "We value your privacy",
  bannerBody: "We use cookies to improve your browsing experience and analyze traffic.",
  bannerAcceptLabel: "Accept all",
  bannerDeclineLabel: "Decline",
  bannerPreferencesLabel: "Preferences",
  optOutEnabled: false,
  optOutRegions: ["US_CA", "US_CO", "US_CT", "US_VA", "US_UT"],
  optOutHeading: "Your privacy choices",
  optOutBody: "Manage whether your personal information may be shared for targeted advertising.",
  optOutPageSlug: "do-not-sell",
  checkoutEmailMarketingEnabled: true,
  version: 1,
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REGION_SET = new Set<string>(PRIVACY_REGIONS);

function plainText(max: number, min = 0) {
  return (value: unknown, field: string): string => {
    if (typeof value !== "string") throw new UserError(400, `${field} must be text`, { field });
    const trimmed = value.trim();
    if ([...trimmed].length < min || [...trimmed].length > max || /[<>]/.test(trimmed)) {
      throw new UserError(400, `${field} must be ${min} to ${max} characters of plain text`, { field });
    }
    return trimmed;
  };
}

function hexColor(value: unknown, field: string): string {
  if (typeof value !== "string" || !HEX_COLOR.test(value.trim())) {
    throw new UserError(400, `${field} must be a 6-digit hex color such as #111827`, { field });
  }
  return value.trim().toLowerCase();
}

function regionList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > 32) {
    throw new UserError(400, `${field} must be a list of region codes`, { field });
  }
  const out: string[] = [];
  for (const [i, item] of value.entries()) {
    if (typeof item !== "string" || !REGION_SET.has(item.trim().toUpperCase())) {
      throw new UserError(400, `Unsupported privacy region at ${field}[${i}]`, { field: `${field}[${i}]` });
    }
    out.push(item.trim().toUpperCase());
  }
  return [...new Set(out)].sort();
}

function pageSlug(value: unknown, field: string): string {
  if (typeof value !== "string" || !SLUG_RE.test(value.trim().toLowerCase())) {
    throw new UserError(400, `${field} must be lowercase letters, digits, and hyphens`, { field });
  }
  return value.trim().toLowerCase();
}

type PrivacyFieldKey = Exclude<keyof PrivacySettingsView, "version">;
type SpecMap = { [K in PrivacyFieldKey]: (value: unknown, field: string) => PrivacySettingsView[K] };

const SPECS: SpecMap = {
  bannerEnabled: readers.bool,
  bannerRegions: regionList,
  bannerPosition: readers.oneOf(...BANNER_POSITIONS),
  bannerTheme: readers.oneOf(...BANNER_THEMES),
  bannerBgHex: hexColor,
  bannerTextHex: hexColor,
  bannerButtonHex: hexColor,
  bannerHeading: plainText(160, 1),
  bannerBody: plainText(1000, 1),
  bannerAcceptLabel: plainText(60, 1),
  bannerDeclineLabel: plainText(60, 1),
  bannerPreferencesLabel: plainText(60, 1),
  optOutEnabled: readers.bool,
  optOutRegions: regionList,
  optOutHeading: plainText(160, 1),
  optOutBody: plainText(2000, 1),
  optOutPageSlug: pageSlug,
  checkoutEmailMarketingEnabled: readers.bool,
};

const SPEC_KEYS = Object.keys(SPECS) as PrivacyFieldKey[];

export function privacySettingsInput(raw: Record<string, unknown>): { patch: Partial<PrivacySettingsView>; expectedVersion?: number } {
  const patch: Record<string, unknown> = {};
  let expectedVersion: number | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "expectedVersion") {
      if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 2_147_483_647) {
        throw new UserError(400, "expectedVersion must be the version you read", { field: key });
      }
      expectedVersion = value as number;
      continue;
    }
    if (!Object.hasOwn(SPECS, key)) {
      throw new UserError(400, `${key} is not a privacy setting`, { field: key });
    }
    const spec = SPECS[key as PrivacyFieldKey];
    patch[key] = spec(value, key);
  }
  if (!Object.keys(patch).length) {
    throw new WriteError(400, "Provide at least one privacy setting to update");
  }
  return { patch: patch as Partial<PrivacySettingsView>, expectedVersion };
}

export async function readPrivacySettings(db: Queryable, orgId: string): Promise<PrivacySettingsView> {
  const [row] = await db.select().from(privacySettings).where(eq(privacySettings.orgId, orgId));
  if (!row) return { ...privacyDefaults, bannerRegions: [...privacyDefaults.bannerRegions], optOutRegions: [...privacyDefaults.optOutRegions] };
  return {
    bannerEnabled: row.bannerEnabled,
    bannerRegions: row.bannerRegions,
    bannerPosition: row.bannerPosition as BannerPosition,
    bannerTheme: row.bannerTheme as BannerTheme,
    bannerBgHex: row.bannerBgHex,
    bannerTextHex: row.bannerTextHex,
    bannerButtonHex: row.bannerButtonHex,
    bannerHeading: row.bannerHeading,
    bannerBody: row.bannerBody,
    bannerAcceptLabel: row.bannerAcceptLabel,
    bannerDeclineLabel: row.bannerDeclineLabel,
    bannerPreferencesLabel: row.bannerPreferencesLabel,
    optOutEnabled: row.optOutEnabled,
    optOutRegions: row.optOutRegions,
    optOutHeading: row.optOutHeading,
    optOutBody: row.optOutBody,
    optOutPageSlug: row.optOutPageSlug,
    checkoutEmailMarketingEnabled: row.checkoutEmailMarketingEnabled,
    version: row.version,
  };
}

export async function savePrivacySettings(tx: Tx, orgId: string, body: Record<string, unknown>) {
  const input = privacySettingsInput(body);
  const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  if (!shop) throw new WriteError(404, "Shop not found");
  const current = await readPrivacySettings(tx, orgId);
  if (input.expectedVersion !== undefined) requireVersion(input.expectedVersion, current.version);
  const changed = SPEC_KEYS.filter((k) => k in input.patch).filter((k) => !isDeepStrictEqual(current[k], input.patch[k]));
  if (!changed.length) return { ...current, unchanged: true };
  const nextVersion = current.version + 1;
  const now = new Date();
  const nextValues = Object.fromEntries(changed.map((k) => [k, input.patch[k]]));
  await tx.insert(privacySettings).values({ orgId, ...nextValues, version: nextVersion, updatedAt: now })
    .onConflictDoUpdate({ target: privacySettings.orgId, set: { ...nextValues, version: nextVersion, updatedAt: now } });
  const after = await readPrivacySettings(tx, orgId);
  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "shop/update",
    payload: { changed: changed.map((k) => `privacy.${k}`), version: after.version },
  });
  return { ...after, unchanged: false };
}

export const privacySettingsExecutors = (write: Write): Executors => ({
  "cm.privacy.settings_update": write(200, (tx, orgId, p: Params) => savePrivacySettings(tx, orgId, object(p.body ?? {}, "body"))),
});

export function registerPrivacySettingsRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write } = kit;
  app.get(`${org}/privacy-settings`, read((db, orgId) => readPrivacySettings(db, orgId)));
  app.patch(`${org}/privacy-settings`, write("cm.privacy.settings_update", async (_orgId, body) => {
    privacySettingsInput(body);
    return { body };
  }));
}
