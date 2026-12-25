export const DEFAULT_PATTERNS = ["src/**/*.test.ts", "scripts/**/*.test.ts", "conformance/**/*.test.ts"];

export type Shard = { index: number; total: number };
export type WeightedFile = { path: string; weight: number };
export type ParsedRunnerFlags = {
  concurrency: number;
  childFlags: string[];
  useSingleProcess: boolean;
  timingReporter: boolean;
  timingDestination: string;
};

const FLAGS_WITH_VALUES = new Set([
  "--test-concurrency", "--test-coverage-branches", "--test-coverage-exclude", "--test-coverage-functions",
  "--test-coverage-include", "--test-coverage-lines", "--test-global-setup", "--test-isolation",
  "--experimental-test-isolation", "--test-name-pattern", "--test-random-seed", "--test-reporter",
  "--test-reporter-destination", "--test-rerun-failures", "--test-shard", "--test-skip-pattern", "--test-timeout",
  "--import", "--require", "-r",
]);

const SINGLE_PROCESS_FLAGS = new Set([
  "--test-shard", "--test-coverage", "--experimental-test-coverage", "--test-coverage-branches",
  "--test-coverage-exclude", "--test-coverage-functions", "--test-coverage-include", "--test-coverage-lines",
  "--test-global-setup", "--test-isolation", "--experimental-test-isolation", "--test-rerun-failures",
  "--watch", "--watch-path", "--watch-preserve-output",
]);

function comparePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareHeaviestFirst(a: WeightedFile, b: WeightedFile): number {
  return b.weight - a.weight || comparePath(a.path, b.path);
}

export function orderByWeight(files: readonly WeightedFile[]): string[] {
  return files.toSorted(compareHeaviestFirst).map(file => file.path);
}

function isTimingReporter(value: string): boolean {
  const normalized = value.replaceAll("\\", "/");
  return normalized === "test-timing-reporter.mjs" || normalized.endsWith("/test-timing-reporter.mjs");
}

function flagName(arg: string): string {
  const eq = arg.indexOf("=");
  return eq >= 0 ? arg.slice(0, eq) : arg;
}

export function parseRunnerFlags(flags: readonly string[], defaultConcurrency: number): ParsedRunnerFlags {
  type Entry = { name: string; raw: string[]; value?: string };
  const entries: Entry[] = [];
  for (let i = 0; i < flags.length; i++) {
    const arg = flags[i]!;
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      entries.push({ name: arg.slice(0, eq), raw: [arg], value: arg.slice(eq + 1) });
    } else if (FLAGS_WITH_VALUES.has(arg) && i + 1 < flags.length) {
      const value = flags[++i]!;
      entries.push({ name: arg, raw: [arg, value], value });
    } else {
      entries.push({ name: arg, raw: [arg] });
    }
  }

  let parsedConcurrency = defaultConcurrency;
  let useSingleProcess = false;
  const reporterIndexes: number[] = [];
  const destIndexes: number[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (SINGLE_PROCESS_FLAGS.has(entry.name)) useSingleProcess = true;
    if (entry.name === "--test-concurrency") {
      const n = Number(entry.value);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`--test-concurrency must be a whole number of at least 1, got "${entry.value ?? ""}"`);
      }
      parsedConcurrency = n;
    } else if (entry.name === "--test-reporter") {
      reporterIndexes.push(i);
    } else if (entry.name === "--test-reporter-destination") {
      destIndexes.push(i);
    }
  }

  const dropped = new Set<number>();
  let timingReporter = false;
  let timingDestination = "stdout";

  for (let k = 0; k < reporterIndexes.length; k++) {
    const rIdx = reporterIndexes[k]!;
    const dIdx = destIndexes[k];
    const rVal = entries[rIdx]!.value ?? "";
    const dVal = dIdx !== undefined ? (entries[dIdx]!.value ?? "stdout") : "stdout";
    if (isTimingReporter(rVal)) {
      timingReporter = true;
      timingDestination = dVal;
      dropped.add(rIdx);
      if (dIdx !== undefined) dropped.add(dIdx);
    } else if (dIdx !== undefined && dVal !== "stdout" && dVal !== "stderr") {
      useSingleProcess = true;
    }
  }
  for (let k = reporterIndexes.length; k < destIndexes.length; k++) {
    const dVal = entries[destIndexes[k]!]!.value ?? "";
    if (dVal !== "stdout" && dVal !== "stderr") useSingleProcess = true;
  }

  const childFlags: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (dropped.has(i) || entry.name === "--test-concurrency") continue;
    childFlags.push(...entry.raw);
  }

  return { concurrency: parsedConcurrency, childFlags, useSingleProcess, timingReporter, timingDestination };
}

export function shouldUsePool(fileCount: number, parsed: ParsedRunnerFlags): boolean {
  return !parsed.useSingleProcess && fileCount > 1 && parsed.concurrency > 1;
}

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

// Each CI shard runs eight files at once in heaviest-first (LPT) order.
const CI_SLOTS = 8;

function slotFinishes(group: WeightedFile[]): number[] {
  const finishes = Array<number>(CI_SLOTS).fill(0);
  for (const next of group.toSorted(compareHeaviestFirst)) {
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
  const ordered = files.toSorted(compareHeaviestFirst);
  // Revisit placements made before smaller files filled remaining slots.
  // Bound planning time even if tiny improvements remain.
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (const file of ordered) {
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
  for (const [index, file] of files.toSorted(compareHeaviestFirst).entries()) {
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
  return groups.map(group => orderByWeight(group));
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
      const name = flagName(arg);
      nodeShard ||= name === "--test-shard";
      flags.push(arg);
      if (FLAGS_WITH_VALUES.has(arg) && i + 1 < args.length) flags.push(args[++i]);
    } else {
      patterns.push(arg);
    }
  }
  if (shard && nodeShard) throw new Error("Use either --shard or Node's --test-shard");
  return shard ? { flags, patterns, shard } : { flags, patterns };
}
