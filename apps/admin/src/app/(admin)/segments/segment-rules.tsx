import { X } from "lucide-react";
import { Button } from "../../../components/ui/button.tsx";
import { NativeSelect } from "../../../components/ui/native-select.tsx";
import { FILTERS, OPERATORS, group, type Predicate, type QueryAst } from "../../../lib/segments.ts";

const input = "min-w-0 w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1 text-sm";
const states = ["subscribed", "not_subscribed", "unsubscribed", "pending"];

function newRule(field: Predicate["field"]): Predicate {
  const op = FILTERS[field].ops[0];
  const value = field === "tax_exempt" ? true : field.endsWith("_state") ? "subscribed" : "";
  return { field, op, value };
}

function Condition({ rule, change }: { rule: Predicate; change: (rule: Predicate) => void }) {
  const { field, op, value } = rule;
  const { label, ops } = FILTERS[field];
  const count = field === "orders_count" || field === "last_order_days_ago";
  const date = field.startsWith("created_");
  const set = (next: Predicate["value"]) => change({ ...rule, value: next });

  return (
    <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-3">
      <NativeSelect aria-label="Filter field" className={input} value={field} onChange={(e) => change(newRule(e.target.value as Predicate["field"]))}>
        {Object.entries(FILTERS).map(([key, option]) => <option key={key} value={key}>{option.label}</option>)}
      </NativeSelect>
      <NativeSelect
        className={input}
        aria-label="Comparison"
        value={op}
        disabled={ops.length === 1}
        onChange={(e) => {
          const next = e.target.value as Predicate["op"];
          change({ field, op: next, value: next === "in" ? [String(value)] : Array.isArray(value) ? value[0] ?? "subscribed" : value });
        }}
      >
        {ops.map((key) => <option key={key} value={key}>{date ? "timestamp" : OPERATORS[key]}</option>)}
      </NativeSelect>
      {field.endsWith("_state") ? (
        <NativeSelect
          className={input} aria-label={label} multiple={op === "in"} required
          value={Array.isArray(value) ? value : String(value)}
          onChange={(e) => set(op === "in" ? Array.from(e.target.selectedOptions, (o) => o.value) : e.target.value)}
        >
          {states.map((state) => <option key={state} value={state}>{state.replaceAll("_", " ")}</option>)}
        </NativeSelect>
      ) : field === "tax_exempt" ? (
        <NativeSelect className={input} aria-label={label} value={String(value)} onChange={(e) => set(e.target.value === "true")}>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </NativeSelect>
      ) : (
        <input
          className={input} aria-label={label} required value={String(value)}
          type={count ? "number" : "text"} min={0} step={1}
          {...(field === "amount_spent_minor" ? { inputMode: "numeric", pattern: "[0-9]+" } : {})}
          placeholder={date ? "2026-01-01T00:00:00Z" : field === "country_code" ? "US" : label}
          onChange={(e) => set(count && e.target.value !== "" ? Number(e.target.value) : e.target.value)}
        />
      )}
    </div>
  );
}

export function SegmentRules({ query, change, depth = 1 }: { query: QueryAst; change: (query: QueryAst) => void; depth?: number }) {
  const { predicates } = query;
  const update = (items: QueryAst["predicates"]) => change({ ...query, predicates: items });

  return (
    <div className="min-w-0 space-y-3 rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3">
      <label className="flex items-center gap-2 text-xs">
        Match
        <NativeSelect
          className="border border-line-strong bg-surface pl-2"
          value={query.combinator}
          onChange={(e) => change({ ...query, combinator: e.target.value === "any" ? "any" : "all" })}
        >
          <option value="all">all</option>
          <option value="any">any</option>
        </NativeSelect>
        of these conditions
      </label>
      {predicates.map((item, i) => {
        const replace = (next: Predicate | QueryAst) => update(predicates.with(i, next));
        return (
          <div key={i} className="flex min-w-0 items-start gap-2">
            {"predicates" in item
              ? <div className="min-w-0 flex-1"><SegmentRules query={item} change={replace} depth={depth + 1} /></div>
              : <Condition rule={item} change={replace} />}
            <Button
              type="button" variant="ghost" size="icon" aria-label="Remove condition"
              disabled={predicates.length === 1} onClick={() => update(predicates.filter((_, j) => i !== j))}
            >
              <X className="size-4" aria-hidden />
            </Button>
          </div>
        );
      })}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={() => update([...predicates, newRule("tag")])}>Add condition</Button>
        {depth < 4 && (
          <Button type="button" variant="secondary" size="sm" onClick={() => update([...predicates, group(newRule("tag"))])}>Add group</Button>
        )}
      </div>
    </div>
  );
}
