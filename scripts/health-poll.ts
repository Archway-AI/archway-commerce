import { parseArgs } from "node:util";
import { sendOpsAlert } from "../src/ops/alerts.ts";
import { OPS_HEALTH_FIELDS, type OpsHealth } from "../src/ops/health-contract.ts";

const ZERO_LIMIT_COUNTS = [
  "staleProviderEvents",
  "outboxRowsOutOfAttempts",
  "openCheckoutsPastExpiry",
  "cancelledOrdersWithRefundOwed",
  "reconcileDifferences",
] as const satisfies readonly (keyof OpsHealth["counts"])[];

type HealthSnapshot = {
  counts: Pick<OpsHealth["counts"],
    (typeof ZERO_LIMIT_COUNTS)[number] | "ordersWithAttention" | "paymentDeclinesLastHour" | "oldestUndeliveredOutboxAgeSeconds">;
  thresholds: Pick<OpsHealth["thresholds"], "oldestUndeliveredOutboxAgeSeconds">;
  lastReconcileAt: OpsHealth["lastReconcileAt"];
};
type AlertLimits = { baseline: number; declineThreshold?: number; allowUnreconciled?: boolean };

const RECONCILE_MAX_AGE_MS = 36 * 60 * 60 * 1_000;

export function healthAlerts(health: HealthSnapshot, limits: AlertLimits, now: number): string[] {
  const { counts, thresholds, lastReconcileAt } = health;
  const alerts: string[] = [];
  for (const count of ZERO_LIMIT_COUNTS) {
    if (counts[count] > 0) alerts.push(`${count} is ${counts[count]} (limit 0)`);
  }
  const age = counts.oldestUndeliveredOutboxAgeSeconds;
  const maxAge = thresholds.oldestUndeliveredOutboxAgeSeconds;
  if (age !== null && age > maxAge) {
    alerts.push(`oldestUndeliveredOutboxAgeSeconds is ${age} (limit ${maxAge})`);
  }
  if (lastReconcileAt === null) {
    if (!limits.allowUnreconciled) alerts.push("lastReconcileAt is missing");
  } else if (now - Date.parse(lastReconcileAt) > RECONCILE_MAX_AGE_MS) {
    alerts.push("lastReconcileAt is older than 36 hours");
  }
  if (counts.ordersWithAttention > limits.baseline) {
    alerts.push(`ordersWithAttention is ${counts.ordersWithAttention} (baseline ${limits.baseline})`);
  }
  if (limits.declineThreshold !== undefined && counts.paymentDeclinesLastHour > limits.declineThreshold) {
    alerts.push(`paymentDeclinesLastHour is ${counts.paymentDeclinesLastHour} (limit ${limits.declineThreshold})`);
  }
  return alerts;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type FieldChecks = { [key: string]: FieldChecks | ((value: unknown) => boolean) };

function invalidField(body: Record<string, unknown>, fields: FieldChecks): string | undefined {
  for (const [key, check] of Object.entries(fields)) {
    const value = body[key];
    if (typeof check === "function") {
      if (!check(value)) return key;
    } else {
      if (!isObject(value)) return key;
      const child = invalidField(value, check);
      if (child !== undefined) return `${key}.${child}`;
    }
  }
}

function nonnegativeInteger(text: string): number {
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value)) throw new Error("Invalid threshold");
  return value;
}

type PollResult = { exitCode: 0 | 1 | 2; lines: string[] };
const failed = (message: string): PollResult => ({ exitCode: 2, lines: [message] });

export async function pollHealth(
  args: string[],
  env: NodeJS.ProcessEnv,
  request = fetch,
  alertRequest?: typeof fetch,
): Promise<PollResult> {
  let limits: AlertLimits;
  let alertLabel: string | undefined;
  try {
    const { values } = parseArgs({
      args,
      options: {
        baseline: { type: "string", default: "0" },
        "decline-threshold": { type: "string" },
        "allow-unreconciled": { type: "boolean", default: false },
        "alert-label": { type: "string" },
      },
    });
    const decline = values["decline-threshold"];
    alertLabel = values["alert-label"]?.trim() || undefined;
    limits = {
      baseline: nonnegativeInteger(values.baseline),
      declineThreshold: decline === undefined ? undefined : nonnegativeInteger(decline),
      allowUnreconciled: values["allow-unreconciled"],
    };
  } catch {
    return failed("Use --baseline and --decline-threshold with nonnegative integers");
  }

  const notifyIfFailed = async (result: PollResult): Promise<PollResult> => {
    if (result.exitCode !== 0) {
      await sendOpsAlert(
        {
          source: "health-poll",
          severity: result.exitCode === 2 ? "critical" : "error",
          title: result.exitCode === 2 ? "Health poller failed" : "Health rule breached",
          lines: result.lines,
        },
        env,
        { label: alertLabel, fetchImpl: alertRequest },
      );
    }
    return result;
  };

  const { HEALTH_URL, CRON_SECRET, VERCEL_AUTOMATION_BYPASS_SECRET_API } = env;
  if (!HEALTH_URL || !CRON_SECRET) return failed("Set HEALTH_URL and CRON_SECRET");
  const url = URL.parse(HEALTH_URL);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    return failed("HEALTH_URL must be an HTTP or HTTPS URL without credentials");
  }

  let response: Response;
  try {
    const headers = new Headers({ authorization: `Bearer ${CRON_SECRET}` });
    if (VERCEL_AUTOMATION_BYPASS_SECRET_API) headers.set("x-vercel-protection-bypass", VERCEL_AUTOMATION_BYPASS_SECRET_API);
    response = await request(url, { headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch {
    return notifyIfFailed(failed("Health route did not answer"));
  }
  if (!response.ok) return notifyIfFailed(failed(`Health route answered HTTP ${response.status}`));

  const body: unknown = await response.json().catch(() => null);
  if (!isObject(body)) return notifyIfFailed(failed("Health route returned invalid health data"));
  const field = invalidField(body, OPS_HEALTH_FIELDS);
  if (field !== undefined) return notifyIfFailed(failed(`Health route returned invalid field ${field}`));
  const lines = healthAlerts(body as OpsHealth, limits, Date.now());
  return notifyIfFailed({ exitCode: lines.length > 0 ? 1 : 0, lines });
}

if (import.meta.main) {
  const { exitCode, lines } = await pollHealth(process.argv.slice(2), process.env);
  for (const line of lines) console.error(line);
  process.exitCode = exitCode;
}
