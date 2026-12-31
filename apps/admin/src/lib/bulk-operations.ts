// Pure helpers for Settings > Bulk operations: the engine's list, the readers of its answers and the row each run shows as.
// No React, no fetch, no clock: a caller passes the time zone.
import type { BadgeTone } from "../components/ui.tsx";
import { formatFileSize } from "./files-editor.ts";
import { formatDateTime } from "./format.ts";

export const BULK_OPERATION_STATUSES = ["created", "running", "canceling", "canceled", "completed", "failed", "expired"] as const;
export type BulkOperationStatus = (typeof BULK_OPERATION_STATUSES)[number];
export type BulkOperationType = "query" | "mutation";

/** One run in GET /bulk-operations. The list carries no download URL, on purpose. */
export type BulkOperation = {
  id: string;
  gid: string;
  type: BulkOperationType;
  status: BulkOperationStatus;
  errorCode: string | null;
  query: string;
  objectCount: number | null;
  rootObjectCount: number | null;
  fileSize: number | null;
  appId: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

/** How many runs the screen asks for; the engine answers newest first. */
export const LIST_LIMIT = 50;
export const listPath = `/bulk-operations?limit=${LIST_LIMIT}`;
export const cancelPath = (id: string): string => `/bulk-operations/${encodeURIComponent(id)}/cancel`;

/** The query as one line, cut at `max` characters. The full text stays available in the row. */
export const QUERY_PREVIEW_LENGTH = 80;
export function truncateQuery(query: string, max = QUERY_PREVIEW_LENGTH): string {
  const line = query.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Only a run that has not finished can be canceled. */
export const canCancel = (status: BulkOperationStatus): boolean => status === "created" || status === "running";

export const statusTone = (status: BulkOperationStatus): BadgeTone => ({
  created: "neutral", running: "warning", canceling: "warning", canceled: "neutral", completed: "success", failed: "danger", expired: "warning",
} satisfies Record<BulkOperationStatus, BadgeTone>)[status];

const isStatus = (value: unknown): value is BulkOperationStatus => BULK_OPERATION_STATUSES.includes(value as BulkOperationStatus);
const orNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The runs in the engine's answer, in its order. A shape that is not a list is null; an entry that is not a run is dropped. */
export function readBulkOperations(data: unknown): BulkOperation[] | null {
  const list = (data as { bulkOperations?: unknown } | null)?.bulkOperations;
  if (!Array.isArray(list)) return null;
  return list.flatMap((raw: Record<string, unknown> | null): BulkOperation[] => {
    if (!raw || typeof raw.id !== "string" || typeof raw.createdAt !== "string" || !isStatus(raw.status)) return [];
    if (raw.type !== "query" && raw.type !== "mutation") return [];
    return [{
      id: raw.id, gid: typeof raw.gid === "string" ? raw.gid : raw.id, type: raw.type, status: raw.status, errorCode: orNull(raw.errorCode),
      query: typeof raw.query === "string" ? raw.query : "", objectCount: count(raw.objectCount), rootObjectCount: count(raw.rootObjectCount),
      fileSize: typeof raw.fileSize === "number" ? raw.fileSize : null, appId: orNull(raw.appId),
      createdAt: raw.createdAt, startedAt: orNull(raw.startedAt), completedAt: orNull(raw.completedAt),
    }];
  });
}

/** What the table shows for one run. Built on the server, so the client draws the same text. */
export type BulkOperationRow = {
  id: string;
  type: BulkOperationType;
  status: BulkOperationStatus;
  /** Why a failed run failed, as the engine's code. */
  errorCode: string | null;
  objects: string;
  rows: string;
  started: string;
  fileSize: string;
  created: string;
  completed: string;
  queryPreview: string;
  query: string;
  cancelable: boolean;
};

export const bulkOperationRow = (op: BulkOperation, timeZone?: string): BulkOperationRow => ({
  id: op.id,
  type: op.type,
  status: op.status,
  errorCode: op.errorCode,
  objects: `${op.objectCount?.toLocaleString("en-US") ?? "—"} / ${op.rootObjectCount?.toLocaleString("en-US") ?? "—"}`,
  rows: op.objectCount?.toLocaleString("en-US") ?? "—",
  started: formatDateTime(op.startedAt, timeZone),
  fileSize: op.fileSize === null ? "—" : formatFileSize(op.fileSize),
  created: formatDateTime(op.createdAt, timeZone),
  completed: formatDateTime(op.completedAt, timeZone),
  queryPreview: truncateQuery(op.query),
  query: op.query,
  cancelable: canCancel(op.status),
});
