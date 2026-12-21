import { shareMinorRounded } from "./money.ts";

function basisPoints(part: bigint, whole: bigint): number | null {
  if (whole === 0n) return null;
  const rounded = shareMinorRounded(part < 0n ? -part : part, 10_000n, whole < 0n ? -whole : whole);
  return Number((part < 0n) === (whole < 0n) ? rounded : -rounded);
}

export function effectiveFeeBps(feeMinor: bigint, grossMinor: bigint): number | null {
  return basisPoints(feeMinor, grossMinor);
}

export function acceptanceRateBps(succeeded: number, total: number): number | null {
  if (!Number.isSafeInteger(succeeded) || !Number.isSafeInteger(total) || succeeded < 0 || succeeded > total) return null;
  return basisPoints(BigInt(succeeded), BigInt(total));
}
