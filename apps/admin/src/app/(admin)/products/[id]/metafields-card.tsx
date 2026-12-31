"use client";

import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { Plus, X } from "lucide-react";
import { card, input, btn } from "../../../../components/inv-ui/styles.ts";
import {
  EDITABLE_TYPES,
  isEditableType,
  metafieldLabel,
  metafieldNameProblem,
  newMetafieldDraft,
  type MetafieldDraft,
} from "../../../../lib/inv/product-cards.ts";

export function MetafieldsCard({
  title,
  drafts,
  onChange,
  empty,
  headerExtra,
  readOnly,
}: {
  title: string;
  readOnly: boolean;
  drafts: MetafieldDraft[];
  onChange: (next: MetafieldDraft[]) => void;
  empty: string;
  headerExtra?: React.ReactNode;
}) {
  const update = (id: string, patch: Partial<MetafieldDraft>) => onChange(drafts.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  return (
    <section className={`${card} divide-y divide-line`} aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        {readOnly && <span className="text-xs text-muted">Read only</span>}
        {headerExtra}
      </div>
      {drafts.length === 0 ? <p className="px-4 py-4 text-sm text-muted">{empty}</p> : null}
      <ul>
        {drafts.map((d) => (
          readOnly || d.appOwned ? (
            <li key={d.id} className="space-y-1 px-4 py-3 text-sm">
              <p className="font-medium text-fg">{metafieldLabel(d)}{d.appOwned && <span className="ml-2 text-xs text-muted">Managed by an app</span>}</p>
              <p className="break-all text-muted">{d.value || "No value"}</p>
            </li>
          ) : <MetafieldRow key={d.id} draft={d} onChange={(patch) => update(d.id, patch)} onRemove={() => onChange(drafts.filter((x) => x.id !== d.id))} />
        ))}
      </ul>
      {!readOnly && <div className="px-4 py-3">
        <button type="button" onClick={() => onChange([...drafts, newMetafieldDraft()])} className={btn.secondary}>
          <Plus className="size-3.5" aria-hidden />
          Add metafield
        </button>
      </div>}
    </section>
  );
}

function MetafieldRow({ draft: d, onChange, onRemove }: { draft: MetafieldDraft; onChange: (patch: Partial<MetafieldDraft>) => void; onRemove: () => void }) {
  const name = metafieldLabel(d);
  const problem = d.isNew ? metafieldNameProblem(d) : null;
  const editable = isEditableType(d.type);
  return (
    <li className="space-y-2 border-t border-line px-4 py-3 first:border-t-0">
      {d.isNew ? (
        <div className="grid gap-2">
          <input aria-label="Metafield namespace" placeholder="Namespace" value={d.namespace} onChange={(e) => onChange({ namespace: e.target.value })} className={input} />
          <input aria-label="Metafield key" placeholder="Key" value={d.key} onChange={(e) => onChange({ key: e.target.value })} className={input} />
          <SimpleSelect ariaLabel="Metafield type" value={d.type} onValueChange={(type) => onChange({ type, value: type === "boolean" ? "true" : d.value })} options={EDITABLE_TYPES.map((t) => ({ value: t.value, label: t.label }))} />
        </div>
      ) : (
        <p className="text-[13px] font-medium text-fg">{name}</p>
      )}
      <div className="flex items-start gap-2 sm:gap-4">
        <div className="min-w-0 flex-1">
          {editable ? <ValueInput draft={d} name={name} onChange={(value) => onChange({ value })} /> : <p className="break-all pt-1.5 text-sm text-muted">{d.value}</p>}
        </div>
        <RemoveButton name={name} onRemove={onRemove} />
      </div>
      {problem ? (
        <p role="alert" className="text-xs text-danger">
          {problem}
        </p>
      ) : null}
    </li>
  );
}

function ValueInput({ draft: d, name, onChange }: { draft: MetafieldDraft; name: string; onChange: (value: string) => void }) {
  const aria = `${name} value`;
  if (d.choices) {
    const choices = d.value && !d.choices.includes(d.value) ? [d.value, ...d.choices] : d.choices;
    return <SimpleSelect className="h-9 text-sm font-normal" ariaLabel={aria} value={d.value} onValueChange={onChange}
      options={[{ value: "", label: "Not set" }, ...choices.map(value => ({ value, label: value }))]} />;
  }
  if (d.type === "boolean") {
    return (
      <SimpleSelect className="h-9 text-sm font-normal" ariaLabel={aria} value={d.value} onValueChange={onChange} options={[{ value: "", label: "Not set" }, { value: "true", label: "True" }, { value: "false", label: "False" }]} />
    );
  }
  if (d.type === "multi_line_text_field") return <textarea aria-label={aria} value={d.value} onChange={(e) => onChange(e.target.value)} rows={3} className={input} />;
  const inputType = d.type === "date" ? "date" : "text";
  return (
    <input
      aria-label={aria}
      type={inputType}
      inputMode={d.type === "number_integer" ? "numeric" : d.type === "number_decimal" ? "decimal" : undefined}
      value={d.value}
      onChange={(e) => onChange(e.target.value)}
      className={input}
    />
  );
}

function RemoveButton({ name, onRemove }: { name: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      onClick={onRemove}
      aria-label={`Remove ${name}`}
      className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg"
    >
      <X className="size-4" aria-hidden />
    </button>
  );
}
