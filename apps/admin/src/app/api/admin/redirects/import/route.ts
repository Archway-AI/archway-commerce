import { readProxyJson } from "../../../../../lib/request-body.ts";
import { privateRoute } from "../../../../../lib/private-route.ts";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { routeSession } from "../../../../../lib/principal.ts";
import { isSameOriginRequest } from "../../../../../lib/same-origin.ts";
import { REDIRECT_BATCH_SIZE, type RedirectImportRow } from "../../../../../lib/redirect-import.ts";
import type { Answer } from "../../../../../lib/action-outcome.ts";

function validRows(rows: unknown): rows is RedirectImportRow[] {
  if (!Array.isArray(rows) || !rows.length || rows.length > REDIRECT_BATCH_SIZE) return false;
  const numbers = new Set<number>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.number) || row.number < 1 || numbers.has(row.number)) return false;
    if (typeof row.path !== "string" || typeof row.target !== "string") return false;
    numbers.add(row.number);
  }
  return true;
}

export const POST = privateRoute(async (request: Request) => {
  const session = await routeSession();
  if (session instanceof Response) return session;
  if (!isSameOriginRequest(request)) return Response.json({ error: "Cross-site write refused." }, { status: 403 });

  const key = request.headers.get("idempotency-key");
  const parsed = await readProxyJson(request);
  if (parsed instanceof Response) return parsed;
  const rows = (parsed.body as { rows?: unknown } | null)?.rows;
  if (!key || !/^[a-f0-9-]{36}$/i.test(key) || !validRows(rows)) {
    return Response.json({ error: "Invalid redirect import batch." }, { status: 400 });
  }

  const approval = request.headers.get("x-archway-approval");
  const results = await Promise.all(rows.map(async ({ path, target, number }): Promise<Answer> => {
    const res = await engineOrgFetch(session, "/redirects", {
      method: "POST", body: { path, target }, idempotencyKey: `redirect-import-${key}-${number}`,
      ...(approval !== null ? { approval } : {}),
    });
    return {
      ok: res.ok, status: res.status, requestId: res.governanceRequestId,
      pending: res.ok ? res.pendingApproval : null,
      data: res.ok ? null : { code: res.code, userErrors: res.userErrors },
      error: res.ok ? null : res.error,
    };
  }));
  return Response.json({ results });
});
