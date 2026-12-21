// Pure boundary parsers for the tax registration and head-office origin admin routes.
// Every refusal throws UserError so HTTP responses carry Shopify's userErrors shape ({ field, message, code }).
import { UserError } from "../admin/input.ts";
import type { AddRegistrationInput, RegistrationStatusFilter, SetOriginInput } from "./registrations.ts";

const COUNTRY_CODE = /^[A-Z]{2}$/;
const STATE_CODE = /^[A-Z0-9]{2,3}$/;
const REGISTRATION_TYPE = /^[a-z0-9_]+$/;
const REGISTRATION_ID = /^[a-zA-Z0-9_-]+$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const ADD_REGISTRATION_FIELDS = new Set(["country", "state", "type", "activeFrom", "expiresAt"]);
const EXPIRE_REGISTRATION_FIELDS = new Set(["expiresAt"]);
const SET_ORIGIN_FIELDS = new Set(["country", "state", "city", "line1", "line2", "postalCode"]);
const STATUS_FILTERS = new Set<RegistrationStatusFilter>(["active", "scheduled", "expired", "all"]);

function ensureObject(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new UserError(400, "body must be an object", { field: null, code: "INVALID" });
  }
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new UserError(400, `Unknown field: ${key}`, { field: [key], code: "INVALID" });
    }
  }
}

function parseCountry(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new UserError(400, "country is required and must be a 2-letter ISO country code", { field: ["country"], code: "INVALID" });
  }
  const country = raw.trim().toUpperCase();
  if (!COUNTRY_CODE.test(country)) {
    throw new UserError(400, "country must be a 2-letter ISO country code", { field: ["country"], code: "INVALID" });
  }
  return country;
}

function parseOptionalAddressText(raw: unknown, field: string, maxLength: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new UserError(400, `${field} must be a string`, { field: [field], code: "INVALID" });
  }
  if (CONTROL_CHARS.test(raw)) {
    throw new UserError(400, `${field} must not contain control characters`, { field: [field], code: "INVALID" });
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) {
    throw new UserError(400, `${field} must be at most ${maxLength} characters`, { field: [field], code: "INVALID" });
  }
  return trimmed;
}

function parseUnixTimestamp(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new UserError(400, `${field} must be a positive integer unix timestamp`, { field: [field], code: "INVALID" });
  }
  return raw;
}

export function addRegistrationInput(body: Record<string, unknown>): AddRegistrationInput {
  ensureObject(body, ADD_REGISTRATION_FIELDS);
  const country = parseCountry(body.country);

  let type: string | undefined;
  if (body.type !== undefined) {
    if (typeof body.type !== "string") {
      throw new UserError(400, "type must be a non-empty string", { field: ["type"], code: "INVALID" });
    }
    const trimmed = body.type.trim();
    if (!trimmed || trimmed.length > 64 || !REGISTRATION_TYPE.test(trimmed)) {
      throw new UserError(400, "type must be 1 to 64 lowercase letters, digits, or underscores", { field: ["type"], code: "INVALID" });
    }
    type = trimmed;
  }

  let state: string | undefined;
  if (body.state !== undefined && body.state !== null) {
    if (typeof body.state !== "string") {
      throw new UserError(400, "state must be a 2 to 3 character code", { field: ["state"], code: "INVALID" });
    }
    const trimmed = body.state.trim().toUpperCase();
    if (trimmed) {
      if (!STATE_CODE.test(trimmed)) {
        throw new UserError(400, "state must be 2 to 3 alphanumeric characters", { field: ["state"], code: "INVALID" });
      }
      state = trimmed;
    }
  }

  if (country === "US" && !state) {
    throw new UserError(400, "US tax registrations require a state", { field: ["state"], code: "INVALID" });
  }
  if (country === "CA" && type === "province_standard" && !state) {
    throw new UserError(400, "Canadian province_standard tax registrations require a state", { field: ["state"], code: "INVALID" });
  }

  let activeFrom: "now" | number | undefined;
  if (body.activeFrom !== undefined) {
    if (body.activeFrom === "now") {
      activeFrom = "now";
    } else if (typeof body.activeFrom === "number" && Number.isSafeInteger(body.activeFrom) && body.activeFrom > 0) {
      activeFrom = body.activeFrom;
    } else {
      throw new UserError(400, "activeFrom must be \"now\" or a positive integer unix timestamp", { field: ["activeFrom"], code: "INVALID" });
    }
  }

  let expiresAt: number | undefined;
  if (body.expiresAt !== undefined) {
    expiresAt = parseUnixTimestamp(body.expiresAt, "expiresAt");
    if (typeof activeFrom === "number" && expiresAt <= activeFrom) {
      throw new UserError(400, "expiresAt must be after activeFrom", { field: ["expiresAt"], code: "INVALID" });
    }
  }

  return {
    country,
    ...(state !== undefined ? { state } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(activeFrom !== undefined ? { activeFrom } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

export function expireRegistrationInput(body: Record<string, unknown>): { expiresAt?: "now" | number } {
  ensureObject(body, EXPIRE_REGISTRATION_FIELDS);
  if (body.expiresAt === undefined) return {};
  if (body.expiresAt === "now") return { expiresAt: "now" };
  if (typeof body.expiresAt === "number" && Number.isSafeInteger(body.expiresAt) && body.expiresAt > 0) {
    return { expiresAt: body.expiresAt };
  }
  throw new UserError(400, "expiresAt must be \"now\" or a positive integer unix timestamp", { field: ["expiresAt"], code: "INVALID" });
}

export function registrationIdParam(raw: string | undefined): string {
  if (typeof raw !== "string") {
    throw new UserError(400, "registrationId is required", { field: ["registrationId"], code: "INVALID" });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || !REGISTRATION_ID.test(trimmed)) {
    throw new UserError(400, "registrationId must be 1 to 128 alphanumeric, hyphen, or underscore characters", { field: ["registrationId"], code: "INVALID" });
  }
  return trimmed;
}

export function registrationStatusQuery(raw: string | undefined): RegistrationStatusFilter {
  if (raw === undefined || !raw.trim()) return "all";
  const trimmed = raw.trim() as RegistrationStatusFilter;
  if (!STATUS_FILTERS.has(trimmed)) {
    throw new UserError(400, "status must be one of active, scheduled, expired, all", { field: ["status"], code: "INVALID" });
  }
  return trimmed;
}

export function setOriginInput(body: Record<string, unknown>): SetOriginInput {
  ensureObject(body, SET_ORIGIN_FIELDS);
  const country = parseCountry(body.country);
  const line1 = parseOptionalAddressText(body.line1, "line1", 255);
  const line2 = parseOptionalAddressText(body.line2, "line2", 255);
  const city = parseOptionalAddressText(body.city, "city", 100);
  const state = parseOptionalAddressText(body.state, "state", 100);
  const postalCode = parseOptionalAddressText(body.postalCode, "postalCode", 100);
  return {
    country,
    ...(line1 !== undefined ? { line1 } : {}),
    ...(line2 !== undefined ? { line2 } : {}),
    ...(city !== undefined ? { city } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(postalCode !== undefined ? { postalCode } : {}),
  };
}
