// Published Shopify Functions resource limits (shopify.dev/docs/apps/build/functions/input-output#limitations).
// Carts up to 200 lines receive the base budgets; larger carts scale linearly in 200-line blocks, up to MAX_CART_SCALE blocks.

export const MAX_MODULE_BYTES = 256 * 1024;
export const MAX_QUERY_BYTES = 3_000;
/** Shopify: "Function input queries can have a maximum calculated query cost of 30." (shopify.dev/docs/api/functions/latest#input-query-limits) */
export const MAX_QUERY_COST = 30;
/** Shopify: "Metafields with values exceeding 10,000 bytes in size will not be returned." A configuration is the discount's metafield. */
export const MAX_CONFIGURATION_BYTES = 10_000;
/** Shopify: "Shopify keeps runs for 30 days" (shopify.dev/docs/apps/build/functions/monitoring-and-errors). */
export const FUNCTION_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const BASE_INSTRUCTION_LIMIT = 11_000_000;
export const MEMORY_LIMIT_BYTES = 10 * 1024 * 1024;
export const STACK_LIMIT_BYTES = 512 * 1024;
export const BASE_INPUT_BYTES = 128 * 1024;
export const BASE_OUTPUT_BYTES = 40_000;
export const MAX_STDERR_BYTES = 1024;
export const DEFAULT_TIMEOUT_MS = 500;
export const BASE_CART_LINES = 200;
/** Shopify documents no ceiling. Past 80 blocks (16,000 lines) the input budget (80 x 128 KiB) already fills the 10 MiB linear memory. */
export const MAX_CART_SCALE = MEMORY_LIMIT_BYTES / BASE_INPUT_BYTES;
/** Shopify: "a maximum of 25 active automatic discounts. This total includes app-based discounts." (docs/edge-cases.md PRICE-03). */
export const MAX_ENABLED_DISCOUNT_FUNCTIONS = 25;

export type ExecutionLimits = {
  instructionLimit: number;
  memoryLimitBytes: number;
  stackLimitBytes: number;
  maxInputBytes: number;
  maxOutputBytes: number;
  maxStderrBytes: number;
  maxModuleBytes: number;
  timeoutMs: number;
};

export function limitsForCart(lineCount: number, overrides: Partial<ExecutionLimits> = {}): ExecutionLimits {
  const scale = Math.min(MAX_CART_SCALE, Math.max(1, Math.ceil(Math.max(1, lineCount) / BASE_CART_LINES)));
  return {
    instructionLimit: overrides.instructionLimit ?? BASE_INSTRUCTION_LIMIT * scale,
    memoryLimitBytes: overrides.memoryLimitBytes ?? MEMORY_LIMIT_BYTES,
    stackLimitBytes: overrides.stackLimitBytes ?? STACK_LIMIT_BYTES,
    maxInputBytes: overrides.maxInputBytes ?? BASE_INPUT_BYTES * scale,
    maxOutputBytes: overrides.maxOutputBytes ?? BASE_OUTPUT_BYTES * scale,
    maxStderrBytes: overrides.maxStderrBytes ?? MAX_STDERR_BYTES,
    maxModuleBytes: overrides.maxModuleBytes ?? MAX_MODULE_BYTES,
    timeoutMs: overrides.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}
