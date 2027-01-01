"use client";

import Link from "next/link";
import { useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, Trash2 } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../../components/governed-notice.tsx";
import { EmptyState, StatusBadge } from "../../../../../components/ui.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { useGovernedAction } from "../../../../../components/use-governed-action.ts";
import { formatDateTime, formatInt } from "../../../../../lib/format.ts";
import {
  canDeleteStandaloneFunction,
  canToggleFunctionDirectly,
  formatFuelUsage,
  formatFunctionSchedule,
  functionRunTone,
  functionTargetLabel,
  registrationManagementHint,
  type AppLinkSummary,
  type FunctionRunsResponse,
  type FunctionRunView,
  type ShopFunctionView,
} from "./functions-model.ts";

function FunctionRow({
  fn: initialFn,
  appLink,
  canWrite,
  timeZone,
  onDeleted,
}: {
  fn: ShopFunctionView;
  appLink?: AppLinkSummary | undefined;
  canWrite: boolean;
  timeZone?: string | undefined;
  onDeleted: (id: string, title: string) => void;
}) {
  const [fn, setFn] = useState(initialFn);
  const [seenKey, setSeenKey] = useState(`${initialFn.id}:${initialFn.version}:${initialFn.enabled}`);
  const nextKey = `${initialFn.id}:${initialFn.version}:${initialFn.enabled}`;
  if (nextKey !== seenKey) {
    setSeenKey(nextKey);
    setFn(initialFn);
  }

  const [runsOpen, setRunsOpen] = useState(false);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [runs, setRuns] = useState<FunctionRunView[] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const toggleAction = fn.enabled ? "disable" : "enable";
  const actionName = fn.enabled ? "cm.function.disable" : "cm.function.enable";
  const keyPrefix = `ui-function-${toggleAction}-${fn.id}`;
  const { busy, feedback, run, startOver } = useGovernedAction([
    { keyPrefix: `ui-function-enable-${fn.id}`, subject: `enabling ${fn.title}` },
    { keyPrefix: `ui-function-disable-${fn.id}`, subject: `disabling ${fn.title}` },
    { keyPrefix: `ui-function-delete-${fn.id}`, subject: `deleting ${fn.title}` },
  ]);

  const directToggle = canToggleFunctionDirectly(fn.target);
  const canDelete = canWrite && canDeleteStandaloneFunction(fn);
  const hint = registrationManagementHint(fn.target);
  const schedule = formatFunctionSchedule(fn.startsAt, fn.endsAt, timeZone);

  async function handleDelete() {
    setConfirmDelete(false);
    const result = await run({
      keyPrefix: `ui-function-delete-${fn.id}`,
      fingerprint: JSON.stringify({ id: fn.id, action: "delete", version: fn.version }),
      subject: `deleting ${fn.title}`,
      noun: "function",
      call: (key) =>
        callAdminApi(`/functions/${encodeURIComponent(fn.id)}?expectedVersion=${fn.version}`, {
          method: "DELETE",
          idempotencyKey: key,
        }),
      ok: `${fn.title} deleted.`,
    });
    if (result?.outcome.kind === "done") {
      onDeleted(fn.id, fn.title);
    }
  }

  async function handleToggle() {
    const body = { expectedVersion: fn.version };
    const result = await run({
      keyPrefix,
      fingerprint: JSON.stringify({ id: fn.id, toggleAction, version: fn.version }),
      subject: `${fn.enabled ? "disabling" : "enabling"} ${fn.title}`,
      noun: "function",
      call: (key) =>
        callAdminApi<ShopFunctionView>(`/functions/${encodeURIComponent(fn.id)}/${toggleAction}`, {
          method: "POST",
          body,
          idempotencyKey: key,
        }),
      ok: fn.enabled ? `${fn.title} disabled.` : `${fn.title} enabled.`,
    });
    if (result?.outcome.kind === "done") {
      const updated = result.answer?.data as Partial<ShopFunctionView> | null | undefined;
      if (updated && typeof updated.enabled === "boolean" && typeof updated.version === "number") {
        const nextEnabled = updated.enabled;
        const nextVersion = updated.version;
        setFn((prev) => ({ ...prev, enabled: nextEnabled, version: nextVersion }));
      } else {
        setFn((prev) => ({ ...prev, enabled: !prev.enabled, version: prev.version + 1 }));
      }
    }
  }

  async function loadRuns() {
    setRunsLoading(true);
    setRunsError(null);
    try {
      const res = await callAdminApi<FunctionRunsResponse>(`/functions/${encodeURIComponent(fn.id)}/runs?limit=20`);
      if (!res.ok || !res.data) {
        setRunsError(res.error ?? "Could not load recent runs.");
        return;
      }
      setRuns(Array.isArray(res.data.runs) ? res.data.runs : []);
    } catch {
      setRunsError("Could not reach the server to load recent runs.");
    } finally {
      setRunsLoading(false);
    }
  }

  function toggleRuns() {
    const next = !runsOpen;
    setRunsOpen(next);
    if (next && runs === null && !runsLoading) {
      void loadRuns();
    }
  }

  return (
    <li className="p-4 space-y-3" data-function-id={fn.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words text-sm font-semibold text-fg">{fn.title}</span>
            <StatusBadge label={fn.enabled ? "Enabled" : "Disabled"} tone={fn.enabled ? "success" : "neutral"} />
            <span className="text-xs text-muted tabular-nums">v{fn.version}</span>
          </div>
          {fn.description && <p className="text-xs text-muted">{fn.description}</p>}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
            <span>
              Handle: <code className="font-mono text-fg">{fn.handle}</code>
            </span>
            <span>
              Target: <span className="text-fg">{functionTargetLabel(fn.target)}</span>{" "}
              <code className="font-mono text-dim">({fn.target})</code>
            </span>
            {schedule && <span>Schedule: <span className="text-fg">{schedule}</span></span>}
            {appLink && (
              <span>
                App:{" "}
                <Link href={appLink.href} className="font-medium text-fg underline underline-offset-4">
                  {appLink.title}
                </Link>
              </span>
            )}
          </div>
          {hint && <p className="text-xs text-muted">{hint}</p>}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={runsOpen}
            onClick={toggleRuns}
          >
            {runsOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
            Recent runs
          </Button>
          {canWrite && directToggle && (
            <Button
              type="button"
              variant={fn.enabled ? "secondary" : "default"}
              size="sm"
              disabled={busy}
              data-archway-action={actionName}
              onClick={() => void handleToggle()}
            >
              {busy ? (fn.enabled ? "Disabling…" : "Enabling…") : fn.enabled ? "Disable" : "Enable"}
            </Button>
          )}
          {canDelete && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label={`Delete ${fn.title}`}
              data-archway-action="cm.function.delete"
              className="text-danger hover:bg-danger/10 hover:text-danger"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="size-3.5" aria-hidden />
              Delete
            </Button>
          )}
        </div>
      </div>

      {canDelete && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${fn.title}?`}
          description="This permanently deletes this standalone Wasm function and stops it from running at checkout. This cannot be undone."
          confirmLabel="Delete function"
          danger
          busy={busy}
          onConfirm={() => void handleDelete()}
        />
      )}

      <GovernedFeedback feedback={feedback} onStartOver={startOver} />

      {runsOpen && (
        <div className="rounded-[var(--radius-md)] border border-line bg-bg p-3 space-y-2" data-testid={`function-runs-${fn.id}`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">Recent runs (up to 20)</span>
            <Button type="button" variant="ghost" size="sm" disabled={runsLoading} onClick={() => void loadRuns()}>
              <RefreshCw className={`size-3.5 ${runsLoading ? "animate-spin" : ""}`} aria-hidden />
              Refresh
            </Button>
          </div>
          {runsError ? (
            <p role="alert" className="text-xs text-danger">{runsError}</p>
          ) : runsLoading && runs === null ? (
            <p className="text-xs text-muted">Loading recent runs…</p>
          ) : !runs || runs.length === 0 ? (
            <p className="text-xs text-muted">No runs recorded yet.</p>
          ) : (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-muted">
                    <th className="py-1.5 pr-3 font-medium">Status</th>
                    <th className="py-1.5 pr-3 font-medium">Duration</th>
                    <th className="py-1.5 pr-3 font-medium">Fuel used</th>
                    <th className="py-1.5 pr-3 font-medium">Error</th>
                    <th className="py-1.5 font-medium text-right">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {runs.map((entry) => (
                    <tr key={entry.id}>
                      <td className="py-1.5 pr-3">
                        <StatusBadge label={entry.status} tone={functionRunTone(entry.status)} />
                      </td>
                      <td className="py-1.5 pr-3 tabular-nums text-fg">{formatInt(entry.durationMs)} ms</td>
                      <td className="py-1.5 pr-3 tabular-nums text-fg">{formatFuelUsage(entry.fuelUsed, entry.fuelLimit)}</td>
                      <td className="py-1.5 pr-3 text-fg">
                        {entry.errorCode || entry.errorMessage ? (
                          <span className="break-words">
                            {entry.errorCode && <code className="font-mono text-danger">{entry.errorCode}</code>}
                            {entry.errorCode && entry.errorMessage ? ": " : ""}
                            {entry.errorMessage ?? ""}
                          </span>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                      <td className="py-1.5 text-right whitespace-nowrap text-muted tabular-nums">
                        {formatDateTime(entry.createdAt, timeZone)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function FunctionsManager({
  functions,
  appLinks = {},
  canWrite,
  timeZone,
  emptyTitle = "No functions installed",
  emptyDescription = "Install a GitHub-repo app with Wasm functions or deploy a function via the Admin API to see it here.",
}: {
  functions: readonly ShopFunctionView[];
  appLinks?: Readonly<Record<string, AppLinkSummary>>;
  canWrite: boolean;
  timeZone?: string | undefined;
  emptyTitle?: string | undefined;
  emptyDescription?: string | undefined;
}) {
  const [deletedIds, setDeletedIds] = useState<string[]>([]);
  const [notice, setNotice] = useState<ActionFeedback | null>(null);
  const visible = functions.filter((fn) => !deletedIds.includes(fn.id));

  function handleDeleted(id: string, title: string) {
    setDeletedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setNotice({ kind: "ok", message: `${title} deleted.` });
  }

  return (
    <div className="space-y-3">
      <GovernedFeedback feedback={notice} />
      {visible.length === 0 ? (
        <EmptyState title={emptyTitle} description={emptyDescription} />
      ) : (
        <ul aria-label="Installed Wasm functions" className="divide-y divide-line overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          {visible.map((fn) => (
            <FunctionRow
              key={fn.id}
              fn={fn}
              appLink={fn.appId ? appLinks[fn.appId] : undefined}
              canWrite={canWrite}
              timeZone={timeZone}
              onDeleted={handleDeleted}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
