export const DEFAULT_PATTERNS = ["src/**/*.test.ts", "scripts/**/*.test.ts", "conformance/**/*.test.ts"];

type Shard = { index: number; total: number };
type WeightedFile = { path: string; weight: number };

const FLAGS_WITH_VALUES = new Set([
  "--test-concurrency", "--test-coverage-branches", "--test-coverage-exclude", "--test-coverage-functions",
  "--test-coverage-include", "--test-coverage-lines", "--test-global-setup", "--test-isolation",
  "--experimental-test-isolation", "--test-name-pattern", "--test-random-seed", "--test-reporter",
  "--test-reporter-destination", "--test-rerun-failures", "--test-shard", "--test-skip-pattern", "--test-timeout",
  "--import", "--require", "-r",
]);

export function concurrency(env: Record<string, string | undefined>): number {
  const asked = env.TEST_CONCURRENCY;
  if (asked !== undefined && asked !== "") {
    const n = Number(asked);
    if (!Number.isInteger(n) || n < 1) throw new Error(`TEST_CONCURRENCY must be a whole number of at least 1, got "${asked}"`);
    return n;
  }
  return 3;
}

export function parseShard(value = ""): Shard {
  const [index, total] = value.split("/").map(Number);
  if (!/^\d+\/\d+$/.test(value) || !Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || index > total) {
    throw new Error(`--shard expects i/n with 1 <= i <= n, got ${JSON.stringify(value)}`);
  }
  return { index, total };
}

// Keep only slow files in the checked-in table. The shorter files average a few
// seconds plus roughly one second per 4 KiB. A separate allowance covers process startup.
const SLOW_SECONDS = 15;

export function testWeight(path: string, bytes: number, measured: Readonly<Record<string, number | undefined>>): number {
  const estimate = Math.min(SLOW_SECONDS, 2 + bytes / 4096);
  return 2 + (measured[path] ?? estimate);
}

export function timingWeights(paths: string[], reports: Record<string, unknown>[]): Record<string, number> {
  const current = new Set(paths);
  const seconds = new Map<string, number>();
  for (const report of reports) {
    for (const [path, ms] of Object.entries(report)) {
      if (!current.has(path)) throw new Error(`unexpected timing for ${path}`);
      if (seconds.has(path)) throw new Error(`duplicate timing for ${path}`);
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) throw new Error(`invalid duration for ${path}`);
      seconds.set(path, Math.round(ms / 1000));
    }
  }
  const weights: Record<string, number> = {};
  for (const path of paths) {
    const value = seconds.get(path);
    if (value === undefined) throw new Error(`missing timing for ${path}`);
    if (value >= SLOW_SECONDS) weights[path] = value;
  }
  return weights;
}

// Node sorts the selected paths before starting eight test processes in CI. A
// long file near the end can keep a shard running after every other slot empties.
const CI_SLOTS = 8;

function slotFinishes(group: WeightedFile[]): number[] {
  const finishes = Array<number>(CI_SLOTS).fill(0);
  for (const next of group.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const slot = finishes.indexOf(Math.min(...finishes));
    finishes[slot] += next.weight;
  }
  return finishes;
}

// Compare the latest finish first. On a tie, improving the next slot can
// free space for a later move without delaying the last finish across the two shards.
function earlier(next: number[], previous: number[]): boolean {
  const after = next.toSorted((a, b) => b - a);
  const before = previous.toSorted((a, b) => b - a);
  const first = after.findIndex((time, i) => time !== before[i]);
  return first >= 0 && after[first] < before[first];
}

function rebalance(groups: WeightedFile[][], files: readonly WeightedFile[]) {
  const finishes = groups.map(slotFinishes);
  const lateFirst = files.toSorted((a, b) => a.path < b.path ? 1 : a.path > b.path ? -1 : 0);
  // Revisit placements made before the small files shifted later starts.
  // Bound planning time even if tiny improvements remain.
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (const file of lateFirst) {
      const from = groups.findIndex(group => group.includes(file));
      if (groups[from].length === 1) continue;
      const remaining = groups[from].toSpliced(groups[from].indexOf(file), 1);
      const left = slotFinishes(remaining);
      if (!earlier(left, finishes[from])) continue;
      for (const [to, group] of groups.entries()) {
        if (to === from) continue;
        const right = slotFinishes([...group, file]);
        if (!earlier([...left, ...right], [...finishes[from], ...finishes[to]])) continue;
        groups[from] = remaining;
        group.push(file);
        finishes[from] = left;
        finishes[to] = right;
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }
}

export function planShards(files: readonly WeightedFile[], total: number): string[][] {
  const groups = Array.from({ length: Math.min(total, files.length) }, (): WeightedFile[] => []);
  const loads = groups.map(() => 0);
  const waveSize = total * CI_SLOTS;
  const multiWave = files.length > waveSize;
  for (const [index, file] of files.toSorted((a, b) => b.weight - a.weight).entries()) {
    // Spread the heaviest wave by average load as well as finish time.
    // Later files can fill idle slots without extending the longest run.
    const costs = multiWave ? groups.map((group, i) => {
      const finish = Math.max(...slotFinishes([...group, file]));
      return index < waveSize ? finish + loads[i] / CI_SLOTS : finish;
    }) : loads;
    const lightest = costs.reduce((best, cost, i) =>
      cost < costs[best] || (cost === costs[best] && loads[i] < loads[best]) ? i : best, 0);
    groups[lightest].push(file);
    loads[lightest] += file.weight;
  }
  if (groups.length > 1 && multiWave) rebalance(groups, files);
  return groups.map(group => group.map(file => file.path));
}

export function shardFiles(files: readonly WeightedFile[], { index, total }: Shard): string[] {
  return planShards(files, total)[index - 1] ?? [];
}

export function checkShards(files: readonly WeightedFile[], shards: readonly Shard[]): number[] {
  const seen = new Set<string>();
  const plan = shards.length ? planShards(files, shards.length) : [];
  const counts = shards.map((shard) => {
    if (shard.total !== shards.length) throw new Error(`Expected shard count ${shard.total}, got ${shards.length}`);
    const selected = plan[shard.index - 1] ?? [];
    if (!selected.length) throw new Error(`Shard ${shard.index}/${shard.total} has no test files`);
    for (const file of selected) {
      if (seen.has(file)) throw new Error(`Test file is in more than one shard: ${file}`);
      seen.add(file);
    }
    return selected.length;
  });
  if (seen.size !== files.length) throw new Error(`Shards cover ${seen.size} of ${files.length} test files`);
  return counts;
}

export function splitArgs(args: string[]): { flags: string[]; patterns: string[]; shard?: Shard } {
  const flags: string[] = [], patterns: string[] = [];
  let shard: Shard | undefined;
  let nodeShard = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      patterns.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--shard" || arg.startsWith("--shard=")) {
      if (shard) throw new Error("Pass --shard once");
      shard = parseShard(arg === "--shard" ? args[++i] : arg.slice("--shard=".length));
    } else if (arg.startsWith("-")) {
      nodeShard ||= arg === "--test-shard" || arg.startsWith("--test-shard=");
      flags.push(arg);
      if (FLAGS_WITH_VALUES.has(arg) && i + 1 < args.length) flags.push(args[++i]);
    } else {
      patterns.push(arg);
    }
  }
  if (shard && nodeShard) throw new Error("Use either --shard or Node's --test-shard");
  return shard ? { flags, patterns, shard } : { flags, patterns };
}
