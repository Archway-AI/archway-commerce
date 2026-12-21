// Input readers for the content admin routes. They throw WriteError(400) with the field name; routes.ts turns that into the response.
import { object, UserError, WriteError } from "../admin/input.ts";

export { object, WriteError };
type Input = Record<string, unknown>;

export function str(value: unknown, field: string, opts: { max?: number; empty?: boolean } = {}): string {
  if (typeof value !== "string" || value.includes("\0")) throw new UserError(400, `${field} must be text`, { field });
  if (!opts.empty && !value.trim()) throw new UserError(400, `${field} must not be empty`, { field });
  if (value.length > (opts.max ?? 5000)) throw new UserError(400, `${field} is too long`, { field });
  return value;
}
export const optStr = (value: unknown, field: string, opts?: { max?: number; empty?: boolean }): string | undefined => (value === undefined ? undefined : str(value, field, opts));
export const nullableStr = (value: unknown, field: string, opts?: { max?: number; empty?: boolean }): string | null | undefined =>
  value === undefined ? undefined : value === null ? null : str(value, field, opts);
export function bool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new UserError(400, `${field} must be true or false`, { field });
  return value;
}
export function int(value: unknown, field: string, max = 1_000_000): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) throw new UserError(400, `${field} must be an integer between 0 and ${max}`, { field });
  return value;
}
export function array(value: unknown, field: string, max = 250): unknown[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max) throw new UserError(400, `${field} must be an array of at most ${max} items`, { field });
  return value;
}
export const oneOf = <const T extends string>(value: unknown, field: string, choices: readonly T[]): T => {
  const hit = choices.find((c) => c === value);
  if (!hit) throw new UserError(400, `${field} must be one of ${choices.join(", ")}`, { field });
  return hit;
};
export function handle(value: unknown, field = "handle"): string {
  const v = str(value, field, { max: 255 });
  if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(v)) throw new UserError(400, `${field} must use lowercase letters, digits, hyphens and underscores`, { field });
  return v;
}
export const items = <T>(value: unknown, field: string, read: (item: Input, at: string) => T, max = 250): T[] | undefined => {
  const list = array(value, field, max);
  return list?.map((item, i) => read(object(item, `${field}[${i}]`), `${field}[${i}]`));
};
