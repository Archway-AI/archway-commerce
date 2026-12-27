// The Shopify Function targets the host runs, each with its API and the discount classes it may produce.
// The cm__functions_target_ck constraint enforces the same pairing in PostgreSQL.
import type { FunctionApiType, FunctionDiscountClass, FunctionTarget } from "../db/schema.ts";

export const VALIDATION_TARGET = "cart.validations.generate.run";
export const CART_TRANSFORM_TARGET = "cart.transform.run";
export const LINES_DISCOUNT_TARGET = "cart.lines.discounts.generate.run";
export const DELIVERY_DISCOUNT_TARGET = "cart.delivery-options.discounts.generate.run";
export const DELIVERY_OPTIONS_TRANSFORM_TARGET = "cart.delivery-options.transform.run";
export const DELIVERY_CUSTOMIZATION_TARGET = "purchase.delivery-customization.run";
export const PAYMENT_METHODS_TRANSFORM_TARGET = "cart.payment-methods.transform.run";
/** Pre-existing merchant and source-app deployments use the earlier operation names. */
export const PAYMENT_CUSTOMIZATION_TARGET = "purchase.payment-customization.run";

export type TargetSpec = {
  apiType: FunctionApiType;
  /** The classes an install may name; empty for a customization, which produces no discount. */
  classes: readonly FunctionDiscountClass[];
  /** What an install gets when it names no classes. */
  defaultClasses: readonly FunctionDiscountClass[];
  /** How the enable limit message names functions of this target. */
  label: string;
};

export const FUNCTION_TARGETS: Record<FunctionTarget, TargetSpec> = {
  [VALIDATION_TARGET]: { apiType: "validation", classes: [], defaultClasses: [], label: "validations" },
  [CART_TRANSFORM_TARGET]: { apiType: "cart_transform", classes: [], defaultClasses: [], label: "cart transforms" },
  [LINES_DISCOUNT_TARGET]: { apiType: "discounts", classes: ["PRODUCT", "ORDER"], defaultClasses: ["PRODUCT"], label: "discount functions" },
  [DELIVERY_DISCOUNT_TARGET]: { apiType: "discounts", classes: ["SHIPPING"], defaultClasses: ["SHIPPING"], label: "discount functions" },
  [DELIVERY_OPTIONS_TRANSFORM_TARGET]: { apiType: "delivery_customization", classes: [], defaultClasses: [], label: "delivery customizations" },
  [DELIVERY_CUSTOMIZATION_TARGET]: { apiType: "delivery_customization", classes: [], defaultClasses: [], label: "delivery customizations" },
  [PAYMENT_METHODS_TRANSFORM_TARGET]: { apiType: "payment_customization", classes: [], defaultClasses: [], label: "payment customizations" },
  [PAYMENT_CUSTOMIZATION_TARGET]: { apiType: "payment_customization", classes: [], defaultClasses: [], label: "payment customizations" },
};

export const isFunctionTarget = (value: unknown): value is FunctionTarget =>
  typeof value === "string" && Object.hasOwn(FUNCTION_TARGETS, value);
