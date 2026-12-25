// External production uptime and edge-guard monitor.
// Verifies public /health (and optional admin /api/health and extra URLs) return HTTP 200, and confirms that
// /internal/ops/health remains blocked at the reverse proxy with HTTP 404. Never echoes response bodies or secrets.
import { parseArgs } from "node:util";
import { sendOpsAlert } from "../src/ops/alerts.ts";

type CheckResult = { exitCode: 0 | 1 | 2; lines: string[] };

const TIMEOUT_MS = 10_000;

function parseHttpUrl(raw: string, label: string): URL | string {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    return `${label} must be an HTTP or HTTPS URL without credentials`;
  }
  return parsed;
}

function withPath(base: URL, path: string): string {
  const prefix = base.pathname.replace(/\/+$/, "");
  return `${base.origin}${prefix}${path}`;
}

async function probeOkJson(url: string, label: string, request: typeof fetch): Promise<string | null> {
  let response: Response;
  try {
    response = await request(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return `${label} did not answer`;
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    return `${label} answered HTTP ${response.status} (expected 200)`;
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || body.ok !== true) {
    return `${label} returned invalid ok payload`;
  }
  return null;
}

async function probeStatus(url: string, expectedStatus: number, label: string, request: typeof fetch): Promise<string | null> {
  let response: Response;
  try {
    response = await request(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return `${label} did not answer`;
  }
  void response.body?.cancel().catch(() => {});
  if (response.status !== expectedStatus) {
    return `${label} expected ${expectedStatus}, got ${response.status}`;
  }
  return null;
}

export async function checkProductionHealth(
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
  alertRequest?: typeof fetch,
  label?: string,
): Promise<CheckResult> {
  const apiRaw = env.PROD_API_URL?.trim();
  if (!apiRaw) return { exitCode: 2, lines: ["Set PROD_API_URL"] };
  const apiUrl = parseHttpUrl(apiRaw, "PROD_API_URL");
  if (typeof apiUrl === "string") return { exitCode: 2, lines: [apiUrl] };

  const adminRaw = env.PROD_ADMIN_URL?.trim();
  let adminUrl: URL | undefined;
  if (adminRaw) {
    const parsed = parseHttpUrl(adminRaw, "PROD_ADMIN_URL");
    if (typeof parsed === "string") return { exitCode: 2, lines: [parsed] };
    adminUrl = parsed;
  }

  const extraUrls: URL[] = [];
  const extraRaw = env.PROD_EXTRA_HEALTH_URLS?.trim();
  if (extraRaw) {
    for (const part of extraRaw.split(",")) {
      const candidate = part.trim();
      if (!candidate) continue;
      const parsed = parseHttpUrl(candidate, "PROD_EXTRA_HEALTH_URLS");
      if (typeof parsed === "string") return { exitCode: 2, lines: [parsed] };
      extraUrls.push(parsed);
    }
  }

  const failures: string[] = [];
  const apiHealth = await probeOkJson(withPath(apiUrl, "/health"), "API /health", request);
  if (apiHealth) failures.push(apiHealth);

  const edgeGuard = await probeStatus(withPath(apiUrl, "/internal/ops/health"), 404, "API /internal/ops/health edge guard", request);
  if (edgeGuard) failures.push(edgeGuard);

  if (adminUrl) {
    const adminHealth = await probeOkJson(withPath(adminUrl, "/api/health"), "Admin /api/health", request);
    if (adminHealth) failures.push(adminHealth);
  }

  for (let index = 0; index < extraUrls.length; index++) {
    const extraCheck = await probeStatus(extraUrls[index]!.href, 200, `Extra health #${index + 1}`, request);
    if (extraCheck) failures.push(extraCheck);
  }

  if (failures.length > 0) {
    await sendOpsAlert(
      {
        source: "prod-health-check",
        severity: "critical",
        title: "Production uptime or edge-guard check failed",
        lines: failures,
      },
      env,
      { label, fetchImpl: alertRequest },
    );
  }

  return { exitCode: failures.length > 0 ? 1 : 0, lines: failures };
}

if (import.meta.main) {
  let label: string | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { "alert-label": { type: "string" } },
    });
    label = values["alert-label"]?.trim() || undefined;
  } catch {
    console.error("Use --alert-label <name>");
    process.exit(2);
  }
  const { exitCode, lines } = await checkProductionHealth(process.env, fetch, undefined, label);
  for (const line of lines) console.error(line);
  process.exitCode = exitCode;
}
