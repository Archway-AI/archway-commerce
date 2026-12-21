"use client";

import { memo, useCallback, useMemo, useState, type KeyboardEvent } from "react";
import { callAdminApi, GovernedFeedback } from "../../../../components/governed-notice.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { cellError, columns, fields, gridRows, prepareBatch, type BulkProduct, type Edits, type Field, type GridRow } from "./bulk-edit.ts";

const choices: Partial<Record<Field, string[]>> = {
  status: ["active", "draft", "archived"],
  taxable: ["Yes", "No"],
  inventoryPolicy: ["deny", "continue"],
};

// Tab follows the native input order. Enter moves vertically, skipping product cells shared by sibling variants.
function navigate(event: KeyboardEvent<HTMLTableElement>) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing || !(event.target instanceof HTMLElement)) return;
  const field = event.target.dataset.field;
  if (!field) return;
  event.preventDefault();
  const cells = [...event.currentTarget.querySelectorAll<HTMLElement>(`[data-field="${field}"]`)];
  cells[cells.indexOf(event.target) + (event.shiftKey ? -1 : 1)]?.focus();
}

const EditorRow = memo(function EditorRow({ row, index, visible, edits, change }: {
  row: GridRow;
  index: number;
  visible: Field[];
  edits: Edits[number] | undefined;
  change: (index: number, field: Field, value: string) => void;
}) {
  const { product, variant, values } = row;
  const label = [product.title, variant?.title, variant?.currency].filter(Boolean).join(" · ");
  return (
    <tr className="border-b border-line last:border-0">
      <th scope="row" className="max-w-44 min-w-36 bg-surface px-3 py-1 text-left text-xs font-medium sm:sticky sm:left-0 sm:z-10">
        <div className="truncate" title={product.title}>{product.title}</div>
        <div className="truncate font-normal text-muted" title={label}>{[variant?.title, variant?.currency].filter(Boolean).join(" · ")}</div>
      </th>
      {visible.map((field) => {
        const initial = values[field];
        if (initial === undefined) return <td key={field} className="border-l border-line bg-surface-subtle" />;
        const value = edits?.[field] ?? initial;
        const dirty = initial !== value;
        const error = dirty && cellError(field, value, variant?.currency ?? "");
        const options = choices[field];
        const control = {
          "aria-label": `${fields[field]} · ${label}`,
          "aria-invalid": Boolean(error),
          "aria-describedby": error ? `error-${index}-${field}` : undefined,
          "data-field": field,
          className: `w-full border bg-transparent px-2 text-[13px] ${error ? "border-danger" : dirty ? "border-primary" : "border-transparent hover:border-line-strong"}`,
          value,
          onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => change(index, field, event.target.value),
        };
        return (
          <td key={field} className={`border-l border-line p-1 align-top ${error ? "bg-danger/10" : dirty ? "bg-primary/10" : ""}`}>
            {options ? (
              <NativeSelect {...control}>
                {!options.includes(initial) && <option value={initial}>{initial}</option>}
                {options.map((option) => <option key={option} value={option}>{option}</option>)}
              </NativeSelect>
            ) : (
              <Input {...control} inputMode={field === "weight" ? "numeric" : field.endsWith("Minor") ? "decimal" : "text"}
                placeholder={field === "tags" ? "Comma-separated" : ""} />
            )}
            {error && <p id={control["aria-describedby"]} className="max-w-48 px-2 py-1 text-xs text-danger">{error}</p>}
          </td>
        );
      })}
    </tr>
  );
});

export function BulkEditor({ products }: { products: BulkProduct[] }) {
  const action = useGovernedAction();
  const rows = useMemo(() => gridRows(products), [products]);
  // Reload after a version conflict must also reset the draft. Keep feedback outside that reset.
  const revision = rows.map(({ product, variant }) => `${product.id}.${product.version}.${variant?.id}.${variant?.version}`).join("/");
  return (
    <div className="min-w-0 max-w-full space-y-3">
      <GovernedFeedback feedback={action.feedback} onStartOver={action.startOver} />
      <Sheet key={revision} rows={rows} action={action} />
    </div>
  );
}

function Sheet({ rows, action }: { rows: GridRow[]; action: ReturnType<typeof useGovernedAction> }) {
  const [hidden, setHidden] = useState<Field[]>([]);
  const visible = useMemo(() => columns.filter((field) => !hidden.includes(field)), [hidden]);
  const [history, setHistory] = useState<Edits[]>([]);
  const edits = history.at(-1) ?? {};
  const { cells, changedRows, error, body } = prepareBatch(rows, edits);
  const change = useCallback((index: number, field: Field, value: string) => {
    setHistory((previous) => {
      const current = previous.at(-1) ?? {};
      const next = { ...current, [index]: { ...current[index], [field]: value } };
      return [...previous.slice(-99), next];
    });
  }, []);

  async function save() {
    if (!body || !cells) return;
    const result = await action.run({
      keyPrefix: `ui-bulk-products-${rows[0]!.product.id}`,
      subject: "the product edits",
      noun: "product or variant",
      fingerprint: JSON.stringify(body),
      call: (idempotencyKey) => callAdminApi("/products/bulk-edit", { method: "POST", body, idempotencyKey }),
      ok: "Product changes saved.",
      durable: false,
    });
    if (result?.outcome.kind === "done" || result?.outcome.kind === "pending") setHistory([]);
  }

  return (
    <>
      <SaveBar gutter="inset" action="cm.product.bulk_edit" dirty={cells > 0} saving={action.busy} onSave={save}
        onDiscard={() => { setHistory([]); action.setFeedback(null); }}
        note={`${changedRows} ${changedRows === 1 ? "row" : "rows"} · ${cells} ${cells === 1 ? "cell" : "cells"}`} />
      {error && <div role="alert" className="banner banner-err flex flex-wrap items-center gap-2">{error}
        {hidden.length > 0 && <Button variant="secondary" size="sm" onClick={() => setHidden([])}>Show all columns</Button>}
      </div>}
      <div className="flex flex-wrap items-start gap-3 text-sm">
        <details className="min-w-0">
          <summary className="cursor-pointer py-1 font-medium">Columns ({visible.length})</summary>
          <div className="grid grid-cols-2 gap-2 py-2 sm:grid-cols-3 lg:grid-cols-4">
            {columns.map((field) => (
              <label key={field} className="flex items-center gap-2">
                <input type="checkbox" checked={visible.includes(field)} disabled={visible.length === 1 && visible.includes(field)}
                  onChange={(event) => setHidden(event.target.checked ? hidden.filter((item) => item !== field) : [...hidden, field])} />
                {fields[field]}
              </label>
            ))}
          </div>
        </details>
        <Button size="sm" variant="secondary" disabled={!history.length || action.busy} onClick={() => setHistory(history.slice(0, -1))}>Undo</Button>
        <span className="py-1 text-xs text-muted">Tab moves across. Enter moves down. Edit shared product fields on the first variant.</span>
      </div>
      <fieldset disabled={action.busy} className="min-w-0 max-w-full">
        <div className="min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-md)] border border-line bg-surface sm:scroll-pl-44">
          <table className="w-full border-collapse text-sm" onKeyDown={navigate} aria-label="Bulk product editor">
            <thead className="bg-surface-subtle text-left text-xs text-muted">
              <tr>
                <th scope="col" className="bg-surface-subtle px-3 py-2 sm:sticky sm:left-0 sm:z-10">Product / variant</th>
                {visible.map((field) => (
                  <th key={field} scope="col" className={`border-l border-line px-3 py-2 font-medium ${field === "title" || field === "tags" ? "min-w-56" : "min-w-40"}`}>{fields[field]}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => <EditorRow key={row.variant?.id ?? row.product.id} row={row} index={index} visible={visible} edits={edits[index]} change={change} />)}
            </tbody>
          </table>
        </div>
      </fieldset>
    </>
  );
}
