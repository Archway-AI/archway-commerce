"use client";

import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { LeaveGuard } from "../../../../components/save-bar.tsx";
import { metafieldValueProblem } from "../../../../lib/metafield-value.ts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useContext, useState } from "react";
import { Plus, X } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { createPortal } from "react-dom";
import { Disclosure } from "@archwayai/ui/ui";
import { FieldFooter } from "./customer-actions.tsx";

export type CustomerMetafieldItem = {
  id: string;
  namespace: string;
  key: string;
  type: string;
  value: string;
};

export type CustomerMetafieldDefinition = {
  id: string;
  namespace: string;
  key: string;
  name: string;
  type: string;
  pinnedPosition: number | null;
};

type RowDraft = {
  id: string;
  namespace: string;
  key: string;
  label: string;
  type: string;
  value: string;
  savedValue: string | null;
  isNew?: boolean;
};

const EDITABLE_TYPES = [
  { value: "single_line_text_field", label: "Single line text" },
  { value: "multi_line_text_field", label: "Multi-line text" },
  { value: "number_integer", label: "Integer" },
  { value: "number_decimal", label: "Decimal" },
  { value: "boolean", label: "True or false" },
  { value: "date", label: "Date" },
] as const;

const inputCls =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none disabled:opacity-60";

function buildInitialRows(
  definitions: readonly CustomerMetafieldDefinition[],
  values: readonly CustomerMetafieldItem[],
): RowDraft[] {
  const byKey = new Map(values.map((v) => [`${v.namespace}.${v.key}`, v]));
  const rows: RowDraft[] = [];
  const seen = new Set<string>();

  for (const def of definitions) {
    const full = `${def.namespace}.${def.key}`;
    seen.add(full);
    const existing = byKey.get(full);
    rows.push({
      id: `def:${def.id}`,
      namespace: def.namespace,
      key: def.key,
      label: def.name || full,
      type: def.type,
      value: existing?.value ?? "",
      savedValue: existing?.value ?? null,
    });
  }

  for (const val of values) {
    const full = `${val.namespace}.${val.key}`;
    if (seen.has(full)) continue;
    rows.push({
      id: `val:${val.id}`,
      namespace: val.namespace,
      key: val.key,
      label: full,
      type: val.type,
      value: val.value,
      savedValue: val.value,
    });
  }

  return rows;
}

export function CustomerMetafieldsCard({
  customerId,
  definitions,
  values,
  canEdit,
}: {
  customerId: string;
  definitions: readonly CustomerMetafieldDefinition[];
  values: readonly CustomerMetafieldItem[];
  canEdit: boolean;
}) {
  const router = useRouter();
  const footer = useContext(FieldFooter);
  const [rows, setRows] = useState<RowDraft[]>(() => buildInitialRows(definitions, values));
  const [removed, setRemoved] = useState<{ namespace: string; key: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const dirty =
    removed.length > 0 ||
    rows.some((r) => (r.isNew ? r.value.trim() !== "" : r.value !== (r.savedValue ?? "")));

  function addRow() {
    setRows((prev) => [
      ...prev,
      {
        id: `new:${crypto.randomUUID()}`,
        namespace: "custom",
        key: "",
        label: "New metafield",
        type: "single_line_text_field",
        value: "",
        savedValue: null,
        isNew: true,
      },
    ]);
  }

  function updateRow(id: string, patch: Partial<RowDraft>) {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }

  function removeRow(row: RowDraft) {
    if (row.savedValue !== null) {
      setRemoved((prev) => [...prev, { namespace: row.namespace, key: row.key }]);
    }
    if (row.isNew) {
      setRows((prev) => prev.filter((r) => r.id !== row.id));
    } else {
      updateRow(row.id, { value: "", savedValue: null });
    }
  }

  const [confirm, setConfirm] = useState(false);
  async function save(confirmed = false) {
    if (!canEdit || busy || !dirty) return;
    setBusy(true);
    setFeedback(null);
    try {
      const toSet: { ownerType: "CUSTOMER"; ownerId: string; namespace: string; key: string; type: string; value: string }[] = [];
      const toDelete: { ownerType: "CUSTOMER"; ownerId: string; namespace: string; key: string }[] = removed.map((r) => ({
        ownerType: "CUSTOMER",
        ownerId: customerId,
        namespace: r.namespace,
        key: r.key,
      }));

      for (const row of rows) {
        const ns = row.namespace.trim();
        const key = row.key.trim();
        if (row.isNew && row.value.trim() === "") continue;
        if (!ns || !key) {
          setFeedback({ kind: "error", message: "Every new metafield needs a namespace and key." });
          return;
        }
        if (row.value === "" && row.savedValue !== null) {
          toDelete.push({ ownerType: "CUSTOMER", ownerId: customerId, namespace: ns, key });
        } else if (row.value !== (row.savedValue ?? "") && row.value !== "") {
          const problem = metafieldValueProblem(row.type, row.value);
          if (problem) {
            setFeedback({ kind: "error", message: `${row.label} · ${problem}` });
            return;
          }
          toSet.push({
            ownerType: "CUSTOMER",
            ownerId: customerId,
            namespace: ns,
            key,
            type: row.type,
            value: row.value,
          });
        }
      }

      if (toDelete.length && !confirmed) {
        setConfirm(true);
        return;
      }
      if (toSet.length > 0) {
        const res = await callAdminApi("/metafields", {
          method: "PUT",
          body: { metafields: toSet },
          idempotencyKey: `ui-cust-mf-set-${customerId}-${crypto.randomUUID()}`,
        });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
          return;
        }
        if (!res.ok) {
          setFeedback({ kind: "error", message: res.error ?? "Could not save customer metafields." });
          return;
        }
      }

      if (toDelete.length > 0) {
        const res = await callAdminApi("/metafields", {
          method: "DELETE",
          body: { metafields: toDelete },
          idempotencyKey: `ui-cust-mf-del-${customerId}-${crypto.randomUUID()}`,
        });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
          return;
        }
        if (!res.ok) {
          setFeedback({ kind: "error", message: res.error ?? "Could not delete customer metafields." });
          return;
        }
      }

      setRows((prev) =>
        prev
          .filter((r) => !r.isNew || r.value !== "")
          .map((r) => ({
            ...r,
            isNew: false,
            label: r.isNew ? `${r.namespace.trim()}.${r.key.trim()}` : r.label,
            savedValue: r.value === "" ? null : r.value,
          })),
      );
      setRemoved([]);
      setFeedback({ kind: "ok", message: "Customer metafields saved." });
      router.refresh();
    } catch {
      setFeedback({ kind: "unknown", message: "Some changes may have been saved. Check the customer before trying again." });
    } finally {
      setBusy(false);
    }
  }

  return (
      <div className="space-y-3" data-testid="customer-metafields-card">
        <LeaveGuard dirty={dirty} />
        <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Delete saved customer fields?"
          description={`This removes ${[...removed, ...rows.filter(r => r.savedValue !== null && !r.value)].map(r => r.namespace + "." + r.key).join(", ")} and submits your other field changes.`}
          danger confirmLabel="Delete and save" onConfirm={() => { setConfirm(false); void save(true); }} />
        {rows.length === 0 ? (
          <p className="text-xs text-muted">
            No customer metafields yet. Define fields in Custom data or add a custom field below.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {rows.map((row) => (
              <li key={row.id} className="space-y-2 py-2.5 first:pt-0 last:pb-0">
                {row.isNew ? (
                  <div className="grid gap-2 sm:grid-cols-3">
                    <input
                      aria-label="Metafield namespace"
                      placeholder="Namespace"
                      value={row.namespace}
                      disabled={!canEdit || busy}
                      onChange={(e) => updateRow(row.id, { namespace: e.target.value })}
                      className={inputCls}
                    />
                    <input
                      aria-label="Metafield key"
                      placeholder="Key"
                      value={row.key}
                      disabled={!canEdit || busy}
                      onChange={(e) => updateRow(row.id, { key: e.target.value })}
                      className={inputCls}
                    />
                    <SimpleSelect ariaLabel="Metafield type" value={row.type} disabled={!canEdit || busy}
                      onValueChange={type => updateRow(row.id, { type, value: type === "boolean" ? "true" : row.value })}
                      options={[...EDITABLE_TYPES]} />
                  </div>
                ) : (
                  <div className="text-xs font-medium text-fg">
                    {row.label === `${row.namespace}.${row.key}` ? row.key.replaceAll("_", " ") : row.label}
                  </div>
                )}

                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    {row.type === "boolean" ? (
                      <SimpleSelect ariaLabel={`${row.label} value`} value={row.value} disabled={!canEdit || busy}
                        onValueChange={value => updateRow(row.id, { value })}
                        options={[{ value: "", label: "Not set" }, { value: "true", label: "True" }, { value: "false", label: "False" }]} />
                    ) : row.type === "multi_line_text_field" ? (
                      <textarea
                        aria-label={`${row.label} value`}
                        rows={2}
                        value={row.value}
                        disabled={!canEdit || busy}
                        onChange={(e) => updateRow(row.id, { value: e.target.value })}
                        className={inputCls}
                      />
                    ) : (
                      <input
                        aria-label={`${row.label} value`}
                        type={row.type === "date" ? "date" : "text"}
                        value={row.value}
                        disabled={!canEdit || busy}
                        placeholder="Not set"
                        onChange={(e) => updateRow(row.id, { value: e.target.value })}
                        className={inputCls}
                      />
                    )}
                  </div>
                  {canEdit && (row.isNew || row.savedValue !== null) && (
                    <button
                      type="button"
                      aria-label={`Remove ${row.label}`}
                      disabled={busy}
                      onClick={() => removeRow(row)}
                      className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg"
                    >
                      <X className="size-4" aria-hidden />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        <Disclosure summary="For developers" className="text-xs">
          <ul className="space-y-1 font-mono wrap-anywhere">
            {rows.filter(row => !row.isNew).map(row => <li key={row.id}>{row.label} · {row.namespace}.{row.key}</li>)}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Link href="/settings/custom-data/metafields/customers" className="underline">Manage definitions</Link>
            {canEdit && <button type="button" onClick={addRow} disabled={busy} className={BUTTON_SECONDARY}>
              <Plus className="mr-1 size-3.5" aria-hidden />Add metafield
            </button>}
          </div>
        </Disclosure>
        {canEdit && footer && createPortal(
          <button type="button" onClick={() => void save()} disabled={!dirty || busy} className={BUTTON_PRIMARY}>
            {busy ? "Saving…" : "Save"}
          </button>, footer,
        )}
        {feedback && <GovernedFeedback feedback={feedback} />}
      </div>
  );
}
