// Input validation for the Wasm functions admin API: collects Shopify-style UserErrorEntry[]
// and validates Wasm module bytes, SHA-256 digest, GraphQL input query, discount classes, and
// DiscountCombinesWithInput before a function is stored.
import { createHash } from "node:crypto";
import { UserError, uuid, WriteError } from "../admin/input.ts";
import type { UserErrorEntry } from "../admin/input.ts";
import type { FunctionApiType, FunctionDiscountClass, FunctionTarget } from "../db/schema.ts";
import { validateFunctionModule } from "./host.ts";
import { functionMetadata, type FunctionUi } from "./ui.ts";
import { validateInputQuery } from "./input.ts";
import { MAX_CONFIGURATION_BYTES, MAX_MODULE_BYTES } from "./limits.ts";
import { CART_TRANSFORM_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET, VALIDATION_TARGET, FUNCTION_TARGETS, LINES_DISCOUNT_TARGET, isFunctionTarget } from "./targets.ts";

export type FunctionCombinesWith = {
  productDiscounts: boolean;
  orderDiscounts: boolean;
  shippingDiscounts: boolean;
};

export type InstallFunctionInput = {
  appId?: string;
  handle: string;
  title: string;
  description?: string | null;
  ui?: FunctionUi;
  apiType: FunctionApiType;
  apiVersion: string;
  target: FunctionTarget;
  exportName: string;
  inputQuery: string;
  wasmBytes: Buffer;
  wasmSha256: string;
  wasmSizeBytes: number;
  discountClasses: FunctionDiscountClass[];
  combinesWith: FunctionCombinesWith;
  configuration: unknown | null;
  /** Shopify's schedule window; absent or null is open-ended. */
  startsAt?: Date | null;
  endsAt?: Date | null;
};

const DEFAULT_API_VERSION = "2026-10";
const DEFAULT_TARGET: FunctionTarget = LINES_DISCOUNT_TARGET;
const TARGET_NAMES = Object.keys(FUNCTION_TARGETS).map((t) => `"${t}"`).join(", ");
/** An ISO 8601 date-time with an explicit offset, as Shopify's DateTime scalar takes it. */
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DEFAULT_EXPORT_NAME = "_start";

const HANDLE_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "appId",
  "handle",
  "title",
  "description",
  "ui",
  "apiType",
  "apiVersion",
  "target",
  "exportName",
  "inputQuery",
  "wasmBase64",
  "wasmSha256",
  "discountClasses",
  "combinesWith",
  "configuration",
  "startsAt",
  "endsAt",
]);

const ALLOWED_COMBINES_WITH_KEYS = new Set([
  "productDiscounts",
  "orderDiscounts",
  "shippingDiscounts",
]);

/** Shopify DiscountAutomaticAppInput fields this slice does not implement: refused by name, so a client sees why instead of "unknown field". */
const UNSUPPORTED_SHOPIFY_FIELDS = new Set(["metafields"]);

const err = (field: string[], message: string, code = "INVALID"): UserErrorEntry => ({ field, message, code });

function decodedBase64Length(compact: string): number {
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return (compact.length / 4) * 3 - padding;
}

export function installFunctionInput(
  raw: Record<string, unknown>,
  opts: { allowDeferredAppId?: boolean } = {},
): InstallFunctionInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WriteError(400, "body must be an object", [{ field: null, message: "body must be an object", code: "INVALID" }]);
  }

  const errors: UserErrorEntry[] = [];

  for (const key of Object.keys(raw)) {
    if (UNSUPPORTED_SHOPIFY_FIELDS.has(key)) {
      errors.push(err([key], `${key} is not supported yet: pass configuration instead. See docs/functions.md`, "NOT_SUPPORTED"));
    } else if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(err([key], `Unknown field "${key}"`));
    }
  }

  let handle = "";
  if (typeof raw.handle !== "string" || raw.handle.length === 0) {
    errors.push(err(["handle"], "handle is required"));
  } else if (raw.handle.length > 255) {
    errors.push(err(["handle"], "handle must be at most 255 characters"));
  } else if (!HANDLE_RE.test(raw.handle)) {
    errors.push(err(["handle"], "handle must use lowercase letters, digits, hyphens and underscores"));
  } else {
    handle = raw.handle;
  }

  let title = "";
  if (typeof raw.title !== "string" || raw.title.includes("\0") || !raw.title.trim()) {
    errors.push(err(["title"], "title is required"));
  } else if (raw.title.length > 255) {
    errors.push(err(["title"], "title must be at most 255 characters"));
  } else {
    title = raw.title;
  }

  let metadata;
  try {
    metadata = functionMetadata(raw);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    errors.push({ field: error.field, code: error.code, message: error.message });
  }

  let target: FunctionTarget = DEFAULT_TARGET;
  let targetValid = true;
  if (raw.target !== undefined) {
    if (!isFunctionTarget(raw.target)) {
      targetValid = false;
      errors.push(err(["target"], `target must be one of ${TARGET_NAMES}`));
    } else {
      target = raw.target;
    }
  }
  const spec = FUNCTION_TARGETS[target];

  const apiType: FunctionApiType = spec.apiType;
  if (raw.apiType !== undefined && targetValid && raw.apiType !== spec.apiType) {
    errors.push(err(["apiType"], `apiType must be "${spec.apiType}" for target "${target}"`));
  }

  let apiVersion = DEFAULT_API_VERSION;
  if (raw.apiVersion !== undefined) {
    if (typeof raw.apiVersion !== "string" || raw.apiVersion.includes("\0") || !raw.apiVersion.trim()) {
      errors.push(err(["apiVersion"], "apiVersion must be a non-empty string"));
    } else if (raw.apiVersion.length > 32) {
      errors.push(err(["apiVersion"], "apiVersion must be at most 32 characters"));
    } else {
      apiVersion = raw.apiVersion;
    }
  }

  let appId: string | undefined;
  if (target === CART_TRANSFORM_TARGET || target === DELIVERY_OPTIONS_TRANSFORM_TARGET || target === PAYMENT_METHODS_TRANSFORM_TARGET || target === VALIDATION_TARGET) {
    if (raw.appId !== undefined || !opts.allowDeferredAppId) {
      appId = uuid(raw.appId, "appId");
    }
    if (apiVersion !== DEFAULT_API_VERSION) errors.push(err(["apiVersion"], "App-bound functions require API version 2026-10"));
  } else if (raw.appId !== undefined) {
    errors.push(err(["appId"], "Only cart transforms, validations, delivery option and payment method transforms may specify an appId"));
  }

  let exportName = DEFAULT_EXPORT_NAME;
  if (raw.exportName !== undefined) {
    if (typeof raw.exportName !== "string" || raw.exportName.includes("\0") || !raw.exportName.trim()) {
      errors.push(err(["exportName"], "exportName must be a non-empty string"));
    } else if (raw.exportName.length > 128) {
      errors.push(err(["exportName"], "exportName must be at most 128 characters"));
    } else {
      exportName = raw.exportName;
    }
  }

  let inputQuery = "";
  if (typeof raw.inputQuery !== "string" || raw.inputQuery.includes("\0")) {
    errors.push(err(["inputQuery"], "inputQuery must be a string"));
  } else {
    const queryCheck = validateInputQuery(raw.inputQuery, target);
    if (!queryCheck.valid) {
      for (const message of queryCheck.errors) {
        errors.push(err(["inputQuery"], message));
      }
    } else {
      inputQuery = raw.inputQuery;
    }
  }

  let wasmBytes: Buffer | undefined;
  let wasmSha256 = "";
  if (typeof raw.wasmBase64 !== "string") {
    errors.push(err(["wasmBase64"], "wasmBase64 is required"));
  } else {
    const compact = raw.wasmBase64.replace(/\s+/g, "");
    if (compact.length === 0) {
      errors.push(err(["wasmBase64"], "wasmBase64 must not be empty"));
    } else if (compact.length % 4 !== 0 || !BASE64_RE.test(compact)) {
      errors.push(err(["wasmBase64"], "wasmBase64 must be valid base64"));
    } else {
      const expectedLen = decodedBase64Length(compact);
      if (expectedLen <= 0) {
        errors.push(err(["wasmBase64"], "Decoded Wasm module must not be empty"));
      } else if (expectedLen > MAX_MODULE_BYTES) {
        errors.push(err(["wasmBase64"], `Wasm module exceeds maximum size of ${MAX_MODULE_BYTES} bytes`, "MODULE_TOO_LARGE"));
      } else {
        const decoded = Buffer.from(compact, "base64");
        if (decoded.byteLength <= 0 || decoded.byteLength > MAX_MODULE_BYTES) {
          errors.push(err(["wasmBase64"], `Wasm module size must be between 1 and ${MAX_MODULE_BYTES} bytes`, "MODULE_TOO_LARGE"));
        } else {
          wasmBytes = decoded;
          wasmSha256 = createHash("sha256").update(decoded).digest("hex");
          const modCheck = validateFunctionModule(decoded, { exportName });
          if (modCheck.status !== "valid") {
            errors.push(err(["wasmBase64"], modCheck.message, modCheck.errorCode));
          }
        }
      }
    }
  }

  if (raw.wasmSha256 !== undefined) {
    if (wasmBytes !== undefined) {
      if (typeof raw.wasmSha256 !== "string" || !SHA256_RE.test(raw.wasmSha256) || raw.wasmSha256 !== wasmSha256) {
        errors.push(err(["wasmSha256"], "wasmSha256 does not match decoded Wasm module bytes"));
      }
    } else if (typeof raw.wasmSha256 !== "string" || !SHA256_RE.test(raw.wasmSha256)) {
      errors.push(err(["wasmSha256"], "wasmSha256 must be a 64-character lowercase hex string"));
    }
  }

  let discountClasses: FunctionDiscountClass[] = [...spec.defaultClasses];
  const classNames = spec.classes.map((c) => `"${c}"`).join(" or ");
  if (raw.discountClasses !== undefined && spec.classes.length === 0) {
    if (!Array.isArray(raw.discountClasses) || raw.discountClasses.length > 0) {
      errors.push(err(["discountClasses"], `A ${target} function produces no discount: leave discountClasses out`));
    }
  } else if (raw.discountClasses !== undefined) {
    if (!Array.isArray(raw.discountClasses) || raw.discountClasses.length === 0) {
      errors.push(err(["discountClasses"], `discountClasses must be a non-empty array of ${classNames}`));
    } else {
      const seen = new Set<FunctionDiscountClass>();
      const deduped: FunctionDiscountClass[] = [];
      for (let i = 0; i < raw.discountClasses.length; i++) {
        const item = raw.discountClasses[i] as FunctionDiscountClass;
        if (!spec.classes.includes(item)) {
          errors.push(err(["discountClasses", String(i)], `discountClasses entries must be ${classNames}`));
        } else if (!seen.has(item)) {
          seen.add(item);
          deduped.push(item);
        }
      }
      discountClasses = deduped;
    }
  }

  const combinesWith: FunctionCombinesWith = {
    productDiscounts: false,
    orderDiscounts: false,
    shippingDiscounts: false,
  };
  if (raw.combinesWith !== undefined) {
    if (!raw.combinesWith || typeof raw.combinesWith !== "object" || Array.isArray(raw.combinesWith)) {
      errors.push(err(["combinesWith"], "combinesWith must be an object"));
    } else {
      const cw = raw.combinesWith as Record<string, unknown>;
      for (const key of Object.keys(cw)) {
        if (!ALLOWED_COMBINES_WITH_KEYS.has(key)) {
          errors.push(err(["combinesWith", key], `Unknown field combinesWith.${key}`));
        }
      }
      for (const key of ["productDiscounts", "orderDiscounts", "shippingDiscounts"] as const) {
        const value = cw[key];
        if (value !== undefined) {
          if (typeof value !== "boolean") {
            errors.push(err(["combinesWith", key], `combinesWith.${key} must be true or false`));
          } else {
            combinesWith[key] = value;
          }
        }
      }
    }
  }

  let configuration: unknown | null = null;
  if (raw.configuration !== undefined && raw.configuration !== null) {
    try {
      const serialized = JSON.stringify(raw.configuration, (_key, value) => {
        if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
          throw new TypeError("Not JSON-serializable");
        }
        if (typeof value === "number" && !Number.isFinite(value)) {
          throw new TypeError("Not JSON-serializable");
        }
        return value;
      });
      if (serialized === undefined) {
        errors.push(err(["configuration"], "configuration must be JSON-serializable"));
      } else if (serialized.includes("\\u0000")) {
        errors.push(err(["configuration"], "configuration must not contain null characters"));
      } else if (Buffer.byteLength(serialized, "utf8") > MAX_CONFIGURATION_BYTES) {
        errors.push(err(["configuration"], `configuration must be at most ${MAX_CONFIGURATION_BYTES} bytes as JSON`));
      } else {
        configuration = JSON.parse(serialized);
      }
    } catch {
      errors.push(err(["configuration"], "configuration must be JSON-serializable"));
    }
  }

  const startsAt = parseDateTime(raw.startsAt, "startsAt", errors);
  const endsAt = parseDateTime(raw.endsAt, "endsAt", errors);
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
    errors.push(err(["endsAt"], "endsAt must be after startsAt"));
  }

  if (errors.length > 0) {
    throw new WriteError(400, errors[0].message, errors);
  }

  return {
    ...(appId ? { appId } : {}),
    handle,
    title,
    ...metadata,
    apiType,
    apiVersion,
    target,
    exportName,
    inputQuery,
    wasmBytes: wasmBytes!,
    wasmSha256,
    wasmSizeBytes: wasmBytes!.byteLength,
    discountClasses,
    combinesWith,
    configuration,
    startsAt,
    endsAt,
  };
}

function parseDateTime(value: unknown, field: string, errors: UserErrorEntry[]): Date | null {
  if (value === undefined || value === null) return null;
  const date = typeof value === "string" && DATE_TIME_RE.test(value) ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) {
    errors.push(err([field], `${field} must be an ISO 8601 date-time with a time zone, like 2026-12-24T00:00:00Z`));
    return null;
  }
  return date;
}
