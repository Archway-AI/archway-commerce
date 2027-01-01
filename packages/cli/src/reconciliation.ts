import { randomUUID } from "node:crypto";

export const RESOLUTIONS = ["confirm", "refund_or_void", "bind_candidate", "mark_failed"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export const RECONCILIATION_PROVIDERS = ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"] as const;
export type ReconciliationProvider = (typeof RECONCILIATION_PROVIDERS)[number];
export const RECONCILIATION_STATES = ["reconciling", "needs_manual_resolution", "unknown"] as const;
export type ReconciliationState = (typeof RECONCILIATION_STATES)[number];

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;
const MAX_LIST_LIMIT = 200;

export type ReconciliationCandidate = {
  id?: string;
  status?: string;
  amountMinor?: string | number | null;
  currency?: string | null;
  createdAt?: string | null;
  correlationTag?: string | null;
  providerReferenceId?: string;
  remoteId?: string;
  orderId?: string | null;
  reason?: string | null;
  note?: string | null;
  [key: string]: unknown;
};

export type ReconciliationOperation = {
  operationId?: string;
  id?: string;
  operationKey?: string;
  provider?: string;
  paymentProvider?: string;
  kind?: string;
  operation?: string;
  state?: string;
  status?: string;
  reason?: string | null;
  orderId?: string | null;
  orderNumber?: number | null;
  checkoutId?: string | null;
  refundId?: string | null;
  providerOperationId?: string | null;
  providerReferenceId?: string | null;
  remoteId?: string | null;
  amountMinor?: string | number | null;
  currency?: string | null;
  candidates?: ReconciliationCandidate[];
  lastErrorCode?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  [key: string]: unknown;
};

export type ReconciliationListCounts = {
  total: number;
  reconciling: number;
  needsManualResolution: number;
  unknown: number;
  unsettledConfirmed?: number;
};

export type ReconciliationWorkerHealth = {
  oldestUnresolvedAt?: string | null;
  backlogCount?: number;
};

export type ReconciliationListResponse = {
  items?: ReconciliationOperation[];
  counts?: ReconciliationListCounts;
  nextCursor?: string | null;
  workerHealth?: ReconciliationWorkerHealth;
  operations?: ReconciliationOperation[];
  [key: string]: unknown;
};

export type ReconciliationResolveResponse = {
  ok?: boolean;
  operationId?: string;
  operationKey?: string;
  provider?: string;
  resolution?: string;
  state?: string;
  status?: string;
  checkoutReleased?: boolean;
  providerReferenceId?: string | null;
  resolvedBy?: string | null;
  resolvedAt?: string | null;
  requestId?: string | null;
  approvalId?: string | null;
  level?: number | null;
  reason?: string | null;
  approvals?: string | null;
  message?: string | null;
  auditId?: string | null;
  [key: string]: unknown;
};

export type ListReconciliationOptions = {
  apiUrl: string;
  orgId: string;
  token: string;
  provider?: string;
  state?: string;
  limit?: string | number;
  cursor?: string;
  fetch: typeof fetch;
};

export type ResolveReconciliationOptions = {
  apiUrl: string;
  orgId: string;
  token: string;
  operationId: string;
  resolution: string;
  providerReferenceId?: string;
  reason: string;
  idempotencyKey?: string;
  fetch: typeof fetch;
};

const scrub = (text: string, token: string) => (token ? text.split(token).join("[token]") : text);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJsonBody(res: Response, url: string, token: string, retryHint?: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await res.text();
  } catch (e) {
    const suffix = retryHint ? ` ${retryHint}` : "";
    throw new Error(scrub(`${url} closed the response after HTTP ${res.status} (${(e as Error).message}).${suffix}`, token));
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function errorDetail(body: unknown): string {
  if (isPlainObject(body)) {
    const msg = body.error ?? body.message;
    if (typeof msg === "string" && msg.trim()) return `: ${msg.trim()}`;
  }
  return "";
}

export async function listReconciliation(o: ListReconciliationOptions): Promise<ReconciliationListResponse> {
  const params = new URLSearchParams();
  if (o.provider !== undefined) {
    const provider = o.provider.trim();
    if (!(RECONCILIATION_PROVIDERS as readonly string[]).includes(provider)) {
      throw new Error(`--provider must be one of ${RECONCILIATION_PROVIDERS.join(", ")}`);
    }
    params.set("provider", provider);
  }
  if (o.state !== undefined) {
    const state = o.state.trim();
    if (!(RECONCILIATION_STATES as readonly string[]).includes(state)) {
      throw new Error(`--state must be one of ${RECONCILIATION_STATES.join(", ")}`);
    }
    params.set("state", state);
  }
  if (o.limit !== undefined) {
    const rawLimit = String(o.limit).trim();
    const parsed = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || !Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIST_LIMIT) {
      throw new Error(`--limit must be an integer between 1 and ${MAX_LIST_LIMIT}`);
    }
    params.set("limit", String(parsed));
  }
  if (o.cursor !== undefined) {
    const cursor = o.cursor.trim();
    if (!cursor) throw new Error("--cursor must not be empty");
    params.set("cursor", cursor);
  }
  const query = params.toString();
  const url = `${o.apiUrl}/admin/v1/orgs/${o.orgId}/payments/reconciliation${query ? `?${query}` : ""}`;
  let res: Response;
  try {
    res = await o.fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${o.token}`, accept: "application/json" },
    });
  } catch (e) {
    throw new Error(scrub(`${url} did not answer (${(e as Error).message})`, o.token));
  }
  const body = await readJsonBody(res, url, o.token);
  if (!res.ok) throw new Error(scrub(`the engine answered ${res.status}${errorDetail(body)}`, o.token));
  if (Array.isArray(body)) return { items: body as ReconciliationOperation[] };
  if (!isPlainObject(body)) throw new Error(`the engine answered ${res.status} with non-JSON body`);
  return body as ReconciliationListResponse;
}

export async function resolveReconciliation(
  o: ResolveReconciliationOptions,
): Promise<{ idempotencyKey: string; httpStatus: number; response: ReconciliationResolveResponse }> {
  const operationId = o.operationId.trim();
  if (!operationId) throw new Error("--operation-id is required");
  if (!(RESOLUTIONS as readonly string[]).includes(o.resolution)) {
    throw new Error(`--resolution must be one of ${RESOLUTIONS.join(", ")}`);
  }
  const resolution = o.resolution as Resolution;
  const providerReferenceId = o.providerReferenceId?.trim() || undefined;
  if (resolution === "bind_candidate" && !providerReferenceId) {
    throw new Error("--provider-reference-id is required when --resolution is bind_candidate");
  }
  const reason = o.reason.trim();
  if (!reason) throw new Error("--reason is required");
  const idempotencyKey = o.idempotencyKey === undefined ? `reconcile-${randomUUID()}` : o.idempotencyKey.trim();
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new Error("--idempotency-key must be 1 to 200 printable ASCII characters without spaces");
  }

  const url = `${o.apiUrl}/admin/v1/orgs/${o.orgId}/payments/reconciliation/${encodeURIComponent(operationId)}/resolve`;
  const retryHint = `Retry with --idempotency-key ${idempotencyKey} to avoid repeating the resolution.`;
  const payload: Record<string, string> = { resolution, reason };
  if (providerReferenceId) payload.providerReferenceId = providerReferenceId;

  let res: Response;
  try {
    res = await o.fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${o.token}`,
        "content-type": "application/json",
        accept: "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw new Error(scrub(`${url} did not answer (${(e as Error).message}). ${retryHint}`, o.token));
  }

  const body = await readJsonBody(res, url, o.token, retryHint);
  if (!res.ok) {
    const suffix = res.status >= 500 ? ` ${retryHint}` : "";
    throw new Error(scrub(`the engine answered ${res.status}${errorDetail(body)}${suffix}`, o.token));
  }
  if (!isPlainObject(body)) {
    throw new Error(`the engine answered ${res.status} with non-JSON body. ${retryHint}`);
  }
  return { idempotencyKey, httpStatus: res.status, response: body as ReconciliationResolveResponse };
}

function formatAmount(amountMinor: number | string | null | undefined, currency: string | null | undefined): string | null {
  if (amountMinor === undefined || amountMinor === null) return null;
  const minor = typeof amountMinor === "string" ? amountMinor.trim() : String(amountMinor);
  if (!minor) return null;
  const code = currency?.trim();
  return code ? `${minor} ${code}` : minor;
}

export function formatReconciliationList(payload: ReconciliationListResponse): string {
  const operations = payload.items ?? payload.operations ?? [];
  const lines: string[] = [
    operations.length
      ? `Unresolved payment operations (${operations.length}):`
      : "No unresolved payment reconciliation operations.",
  ];
  if (payload.counts && payload.counts.unsettledConfirmed !== undefined) {
    const c = payload.counts;
    lines.push(
      `Counts: total=${c.total} reconciling=${c.reconciling} needs_manual_resolution=${c.needsManualResolution} unknown=${c.unknown} unsettled_confirmed=${c.unsettledConfirmed}`,
    );
  }
  if (payload.workerHealth) {
    const parts = [
      payload.workerHealth.backlogCount !== undefined ? `backlogCount=${payload.workerHealth.backlogCount}` : null,
      payload.workerHealth.oldestUnresolvedAt !== undefined
        ? `oldestUnresolvedAt=${payload.workerHealth.oldestUnresolvedAt ?? "none"}`
        : null,
    ].filter(Boolean);
    if (parts.length) lines.push(`Worker health: ${parts.join(" ")}`);
  }
  for (const op of operations) {
    const id = op.operationId ?? op.id ?? op.operationKey ?? "(unknown)";
    const provider = op.provider ?? op.paymentProvider ?? "unknown";
    const kind = op.kind ?? op.operation ?? "operation";
    const state = op.state ?? op.status ?? "unresolved";
    const head = [`- ${id}`, `[${provider}/${kind}]`, `state=${state}`];
    const amount = formatAmount(op.amountMinor, op.currency);
    if (amount) head.push(`amount=${amount}`);
    lines.push(head.join(" "));
    const providerRef = op.providerOperationId ?? op.providerReferenceId ?? op.remoteId;
    const refs = [
      op.operationKey && op.operationKey !== id ? `key=${op.operationKey}` : null,
      op.orderNumber !== undefined && op.orderNumber !== null ? `order=#${op.orderNumber}` : null,
      op.orderId ? (op.orderNumber !== undefined && op.orderNumber !== null ? `orderId=${op.orderId}` : `order=${op.orderId}`) : null,
      op.checkoutId ? `checkout=${op.checkoutId}` : null,
      op.refundId ? `refund=${op.refundId}` : null,
      providerRef ? `ref=${providerRef}` : null,
    ].filter(Boolean);
    if (refs.length) lines.push(`  ${refs.join(" ")}`);
    const detail = op.reason ?? op.lastErrorCode;
    if (detail) lines.push(`  reason: ${detail}`);
    const candidates = op.candidates ?? [];
    if (candidates.length) {
      lines.push(`  candidates (${candidates.length}):`);
      for (const c of candidates) {
        const ref = c.id ?? c.providerReferenceId ?? c.remoteId ?? "(unknown)";
        const candidateAmount = formatAmount(c.amountMinor, c.currency);
        const parts = [
          `    * ${ref}`,
          c.status ? `status=${c.status}` : null,
          candidateAmount ? `amount=${candidateAmount}` : null,
          c.createdAt ? `at=${c.createdAt}` : null,
          c.correlationTag ? `tag=${c.correlationTag}` : null,
          c.reason ?? c.note ?? null,
        ].filter(Boolean);
        lines.push(parts.join(" "));
      }
    }
  }
  if (typeof payload.nextCursor === "string" && payload.nextCursor.trim()) {
    lines.push(`Next cursor: ${payload.nextCursor.trim()}`);
  }
  return lines.join("\n");
}

export function formatReconciliationResolution(
  result: { idempotencyKey: string; httpStatus?: number; response: ReconciliationResolveResponse },
  fallback: { operationId: string; resolution: string; providerReferenceId?: string },
): string {
  const r = result.response;
  const id = r.operationId ?? r.operationKey ?? fallback.operationId;
  const resolution = r.resolution ?? fallback.resolution;
  const state = r.state ?? r.status;
  const ref = r.providerReferenceId ?? fallback.providerReferenceId;

  if (result.httpStatus === 202 || r.status === "pending_approval") {
    const approvalId = r.approvalId ?? r.requestId;
    return [
      `Approval required for payment operation ${id}`,
      ...(approvalId ? [`Approval ID: ${approvalId}`] : []),
      `Resolution: ${resolution}`,
      ...(r.status ? [`Status: ${r.status}`] : []),
      ...(r.level !== undefined && r.level !== null ? [`Level: ${r.level}`] : []),
      ...(r.reason ? [`Reason: ${r.reason}`] : []),
      ...(r.message ? [`Message: ${r.message}`] : []),
      ...(r.approvals ? [`Approvals: ${r.approvals}`] : []),
      `Idempotency key: ${result.idempotencyKey}`,
    ].join("\n");
  }

  if (r.state === "reconciling" || r.checkoutReleased === false) {
    const heading = r.checkoutReleased === false
      ? `Reconciling payment operation ${id}: checkout release pending`
      : `Reconciling payment operation ${id}: settlement still in progress`;
    return [
      heading,
      `Resolution: ${resolution}`,
      ...(state ? [`State: ${state}`] : []),
      ...(r.checkoutReleased === false ? ["Checkout release: pending (manual or worker release still required)"] : []),
      ...(ref ? [`Provider reference: ${ref}`] : []),
      ...(r.resolvedBy ? [`Updated by: ${r.resolvedBy}`] : []),
      ...(r.resolvedAt ? [`Updated at: ${r.resolvedAt}`] : []),
      `Idempotency key: ${result.idempotencyKey}`,
      ...(r.auditId ? [`Audit ID: ${r.auditId}`] : []),
      ...(r.requestId ? [`Request ID: ${r.requestId}`] : []),
    ].join("\n");
  }

  const lines = [
    `Resolved payment operation ${id}`,
    `Resolution: ${resolution}`,
    ...(state ? [`State: ${state}`] : []),
    ...(ref ? [`Provider reference: ${ref}`] : []),
    ...(r.resolvedBy ? [`Resolved by: ${r.resolvedBy}`] : []),
    ...(r.resolvedAt ? [`Resolved at: ${r.resolvedAt}`] : []),
    `Idempotency key: ${result.idempotencyKey}`,
    ...(r.auditId ? [`Audit ID: ${r.auditId}`] : []),
    ...(r.requestId ? [`Request ID: ${r.requestId}`] : []),
  ];
  return lines.join("\n");
}
