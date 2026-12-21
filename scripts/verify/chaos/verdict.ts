// How one chaos scenario is judged. Pure functions, unit-tested without Toxiproxy (chaos.test.ts).
//   - A failed check is a finding: FAIL, exit 1. So is an unexpected error once the fault is in place (the product broke during the scenario).
//   - A scenario with no checks is not a pass: FAIL (a harness defect must not look green).
//   - Every check held, but nothing shows the fault fired (the witness): CANNOT RUN, exit 3, which the verify CLI reports as skipped (incomplete).
//   - Setup failed before the fault (engine start, seeding, a checkout that must work first): CANNOT RUN, exit 3.

export type Check = { name: string; ok: boolean; detail: string };
/** Evidence that the injected fault reached the system under test (a slow first answer, a failed first answer, a stuck delivery). */
export type Witness = { fired: boolean; detail: string };

export const EXIT = { pass: 0, fail: 1, cannotRun: 3 } as const;
export type ScenarioStatus = "pass" | "fail" | "cannot-run";

/** Thrown for a failure before the fault is injected: the scenario could not run, which says nothing about the product. */
export class SetupError extends Error {
  constructor(message: string) { super(message); this.name = "SetupError"; }
}

/** Runs setup work; any error it throws becomes a SetupError. */
export async function setup<T>(what: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(`setup (${what}): ${(error as Error).message}`);
  }
}

export function scenarioVerdict(checks: readonly Check[], witness: Witness): { status: ScenarioStatus; exit: number; reason: string } {
  if (!checks.length) return { status: "fail", exit: EXIT.fail, reason: "the scenario made no checks" };
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) return { status: "fail", exit: EXIT.fail, reason: `${failed.length} check(s) failed: ${failed.map((c) => c.name).join("; ")}` };
  if (!witness.fired) return { status: "cannot-run", exit: EXIT.cannotRun, reason: `the fault did not demonstrably fire: ${witness.detail}` };
  return { status: "pass", exit: EXIT.pass, reason: `every check held; fault witnessed: ${witness.detail}` };
}

/** The verdict of a scenario that threw: before the fault, it could not run; after it, the product broke (a finding). */
export function errorVerdict(error: unknown): { status: ScenarioStatus; exit: number; reason: string } {
  const message = (error as Error)?.message ?? String(error);
  return error instanceof SetupError
    ? { status: "cannot-run", exit: EXIT.cannotRun, reason: message }
    : { status: "fail", exit: EXIT.fail, reason: `unexpected error while the fault was in place: ${message}` };
}

type Intent = Record<string, unknown> & { status?: unknown; metadata?: unknown };

/** No double charge: at most one SUCCEEDED PaymentIntent per checkout (metadata checkout_id), whatever the attempt or key. */
export function noDoubleCharge(intents: readonly Intent[]): Check {
  const perCheckout = new Map<string, number>();
  for (const pi of intents) {
    if (pi.status !== "succeeded") continue;
    const checkout = String((pi.metadata as Record<string, unknown> | undefined)?.checkout_id ?? "unknown");
    perCheckout.set(checkout, (perCheckout.get(checkout) ?? 0) + 1);
  }
  const worst = Math.max(0, ...perCheckout.values());
  return { name: "no double charge: at most one succeeded PaymentIntent per checkout", ok: worst <= 1, detail: `${intents.length} PaymentIntent(s) at the stand-in; at most ${worst} succeeded per checkout` };
}

/** B's allowed delivery latency with A tarpitted: 3x the baseline, with a 1 s floor for a baseline of a few milliseconds. */
export const isolationLimit = (baselineMs: number) => Math.max(3 * baselineMs, baselineMs + 1000);

export function isolationCheck(expected: number, baseline: { received: number; latencyMs: number | null }, tarpit: { received: number; latencyMs: number | null }): Check {
  const limit = baseline.latencyMs === null ? null : isolationLimit(baseline.latencyMs);
  const ok = baseline.received === expected && tarpit.received === expected && limit !== null && tarpit.latencyMs !== null && tarpit.latencyMs <= limit;
  return {
    name: "B gets all its deliveries while A is a tarpit, within 3x its baseline (1 s floor)", ok,
    detail: `baseline ${baseline.received}/${expected} in ${baseline.latencyMs} ms; with the tarpit ${tarpit.received}/${expected} in ${tarpit.latencyMs} ms; limit ${limit} ms`,
  };
}
