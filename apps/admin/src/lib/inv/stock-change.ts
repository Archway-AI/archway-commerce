export function adjustedQuantity(available: number, value: string): number | null {
  const delta = Number(value);
  const result = available + delta;
  return value.trim() && Number.isSafeInteger(delta) && Number.isSafeInteger(result) && result >= 0 ? result : null;
}
