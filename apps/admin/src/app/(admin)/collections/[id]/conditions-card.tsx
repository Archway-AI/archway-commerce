"use client";

import { Plus, X } from "lucide-react";
import {
  COLUMNS,
  COLUMN_ORDER,
  MAX_ROWS,
  changeColumn,
  changeRelation,
  columnLabel,
  newRow,
  relationLabel,
  relationsFor,
  valueKind,
  type ConditionRow,
  type Relation,
  type RuleColumn,
} from "../../../../lib/inv/collection-rules.ts";
import { btn, input } from "../../../../components/inv-ui/styles.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

export type CollectionType = "manual" | "smart";

/** Choose a collection type. Smart collections match all or any of the conditions, with one column, relation and value per row. */
export function ConditionsCard({
  type,
  rows,
  matchAll,
  problems,
  onType,
  onRows,
  onMatchAll,
}: {
  type: CollectionType;
  rows: ConditionRow[];
  matchAll: boolean;
  problems: Record<string, string>;
  onType: (t: CollectionType) => void;
  onRows: (rows: ConditionRow[]) => void;
  onMatchAll: (all: boolean) => void;
}) {
  const update = (id: string, next: ConditionRow) => onRows(rows.map((r) => (r.id === id ? next : r)));

  return (
    <div className="space-y-4 border-b border-line px-4 py-4">
      <fieldset>
        <legend className="mb-1.5 text-xs font-medium text-fg">Collection type</legend>
        <div className="space-y-1.5">
          {(
            [
              ["manual", "Manual", "Add products to this collection one by one."],
              ["smart", "Smart", "Existing and future products that match the conditions you set are added automatically."],
            ] as const
          ).map(([value, title, help]) => (
            <label key={value} className="flex cursor-pointer items-start gap-2.5 text-sm">
              <input
                type="radio"
                name="collection-type"
                value={value}
                checked={type === value}
                onChange={() => {
                  onType(value);
                  if (value === "smart" && rows.length === 0) onRows([newRow()]);
                }}
                className="mt-0.5 size-4"
              />
              <span>
                <span className="font-medium text-fg">{title}</span>
                <span className="block text-[13px] text-muted">{help}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {type === "smart" && (
        <div className="space-y-3">
          <p data-testid="collection-source-scope" className="rounded-[var(--radius-md)] border border-line bg-surface-strong/40 px-3 py-2 text-xs text-muted">
            Single automatic rule source. Products are included strictly when they match these conditions; manual inclusions or exclusions require a Manual collection.
          </p>
          <fieldset>
            <legend className="mb-1.5 text-xs font-medium text-fg">Products must match</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input type="radio" name="match-mode" checked={matchAll} onChange={() => onMatchAll(true)} className="size-4" />
                all conditions
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input type="radio" name="match-mode" checked={!matchAll} onChange={() => onMatchAll(false)} className="size-4" />
                any condition
              </label>
            </div>
          </fieldset>

          <ul className="space-y-2" aria-label="Conditions">
            {rows.map((row, i) => (
              <ConditionRowEditor
                key={row.id}
                row={row}
                index={i}
                problem={problems[row.id]}
                canRemove={rows.length > 1}
                onChange={(next) => update(row.id, next)}
                onRemove={() => onRows(rows.filter((r) => r.id !== row.id))}
              />
            ))}
          </ul>
          <button type="button" onClick={() => onRows([...rows, newRow()])} disabled={rows.length >= MAX_ROWS} className={btn.secondary}>
            <Plus className="size-3.5" aria-hidden />
            Add another condition
          </button>
        </div>
      )}
    </div>
  );
}

function ConditionRowEditor({
  row,
  index,
  problem,
  canRemove,
  onChange,
  onRemove,
}: {
  row: ConditionRow;
  index: number;
  problem: string | undefined;
  canRemove: boolean;
  onChange: (row: ConditionRow) => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  const kind = valueKind(row.column, row.relation);
  const editable = COLUMNS[row.column].offered;
  const columns: RuleColumn[] = editable ? COLUMN_ORDER : [row.column];
  const relations: readonly Relation[] = relationsFor(row.column);

  return (
    <li className="space-y-1">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)] sm:items-center">
        <NativeSelect
          aria-label={`Condition ${n} column`}
          value={row.column}
          disabled={!editable}
          onChange={(e) => onChange(changeColumn(row, e.target.value as RuleColumn))}
          className={input}
        >
          {columns.map((c) => (
            <option key={c} value={c}>
              {columnLabel(c)}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label={`Condition ${n} relation`}
          value={row.relation}
          disabled={!editable}
          onChange={(e) => onChange(changeRelation(row, e.target.value as Relation))}
          className={input}
        >
          {relations.map((r) => (
            <option key={r} value={r}>
              {relationLabel(r, row.column)}
            </option>
          ))}
        </NativeSelect>
        <div className="flex items-center gap-2">
          {kind === "none" ? (
            <span aria-hidden className="hidden flex-1 sm:block" />
          ) : kind === "boolean" ? (
            <NativeSelect aria-label={`Condition ${n} value`} value={row.value} onChange={(e) => onChange({ ...row, value: e.target.value })} className={input}>
              <option value="true">Yes</option>
              <option value="false">No</option>
            </NativeSelect>
          ) : (
            <input
              aria-label={`Condition ${n} value`}
              aria-invalid={problem ? true : undefined}
              value={row.value}
              disabled={!editable}
              inputMode={kind === "number" ? "decimal" : undefined}
              onChange={(e) => onChange({ ...row, value: e.target.value })}
              className={`${input} flex-1`}
            />
          )}
          <button
            type="button"
            onClick={onRemove}
            disabled={!canRemove}
            aria-label={`Remove condition ${n}`}
            className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </div>
      {problem ? (
        <p role="alert" className="text-xs text-danger">
          {problem}
        </p>
      ) : null}
      {!editable ? <p className="text-xs text-muted">This condition was set up outside this screen. Remove it to change the collection&apos;s rules here.</p> : null}
    </li>
  );
}
