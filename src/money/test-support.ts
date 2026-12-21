// A seeded random source and a property runner for the money tests, on node:test alone (no property-test dependency: the cases here need
// integers, picks and sizes, which this covers in a few lines, and a failure prints the seed and case that reproduce it).
//
// PROPERTY_SEED=<n> reruns with another seed; PROPERTY_RUNS=<n> changes the number of cases.

/** mulberry32: a 32-bit generator, enough for test cases. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Random = {
  /** An integer in [lo, hi]. */
  int(lo: number, hi: number): number;
  /** A bigint in [lo, hi], uniform. */
  big(lo: bigint, hi: bigint): bigint;
  /** A bigint in [0, 10^digits), its number of digits uniform first, so small values come up as often as large ones. */
  size(maxDigits: number): bigint;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
};

export function random(seed: number): Random {
  const next = mulberry32(seed);
  const big = (lo: bigint, hi: bigint) => {
    const span = hi - lo + 1n;
    let r = 0n;
    for (let bits = 0n; 1n << bits < span * 1024n; bits += 32n) r = (r << 32n) | BigInt(Math.floor(next() * 4294967296));
    return lo + (r % span);
  };
  return {
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    big,
    size: (maxDigits) => big(0n, 10n ** BigInt(Math.floor(next() * maxDigits) + 1) - 1n),
    pick: (items) => items[Math.floor(next() * items.length)],
    chance: (p) => next() < p,
  };
}

const SEED = Number(process.env.PROPERTY_SEED ?? 20261208);
const RUNS = Number(process.env.PROPERTY_RUNS ?? 2000);

/** Runs `body` on `runs` cases from one seeded source. A failing case is rethrown with the seed and case number that reproduce it. */
export function forAll(body: (r: Random, n: number) => void, runs = RUNS, seed = SEED): void {
  const r = random(seed);
  for (let n = 0; n < runs; n++) {
    try {
      body(r, n);
    } catch (error) {
      throw new Error(`property failed on case ${n} (PROPERTY_SEED=${seed}): ${(error as Error).message}`, { cause: error });
    }
  }
}
