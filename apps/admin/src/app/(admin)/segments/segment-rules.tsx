import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { X } from "lucide-react";
import { Button } from "../../../components/ui/button.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { FILTERS, OPERATORS, knownRule, group, type Predicate, type QueryAst } from "../../../lib/segments.ts";

const input = "min-w-0 w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1 text-sm";
const states = ["subscribed", "not_subscribed", "unsubscribed", "pending"];

function newRule(field: Predicate["field"]): Predicate {
  const op = FILTERS[field].ops[0];
  const value = field === "tax_exempt" ? true : field.endsWith("_state") ? "subscribed" : "";
  return { field, op, value };
}

function Condition({ rule, change }: { rule: Predicate; change: (rule: Predicate) => void }) {
  if (!knownRule(rule)) return <code className="min-w-0 break-all">{JSON.stringify(rule)}</code>;
  const { field, op, value } = rule;
  const { label, ops } = FILTERS[field];
  const count = field === "orders_count" || field === "last_order_days_ago";
  const date = field.startsWith("created_");
  const set = (next: Predicate["value"]) => change({ ...rule, value: next });

  return (
    <div className="grid min-w-0 max-w-[37rem] flex-1 gap-3 sm:grid-cols-[1.4fr_1.15fr_1fr]">
      <SimpleSelect className="text-sm! font-normal!" ariaLabel="Filter field" value={field} onValueChange={next => change(newRule(next as Predicate["field"]))}
        options={Object.entries(FILTERS).map(([value, option]) => ({ value, label: value === "email_marketing_state" ? "Gets email" : option.label }))} />
      <SimpleSelect className="text-sm! font-normal!" ariaLabel="Comparison" value={op} disabled={ops.length === 1}
        onValueChange={key => {
          const next = key as Predicate["op"];
          change({ field, op: next, value: next === "in" ? [String(value)] : Array.isArray(value) ? value[0] ?? "subscribed" : value });
        }}
        options={ops.map(key => ({ value: key, label: date ? "timestamp" : key === "gte" ? "is at least" : OPERATORS[key] }))} />
      {field.endsWith("_state") ? (
        op === "in" && Array.isArray(value) ? (
          <fieldset aria-label={label} className="space-y-1 text-sm">
            {states.map(state => <label key={state} className="flex gap-2">
              <SharedCheckbox checked={value.includes(state)}
                onCheckedChange={selectedValue => set(selectedValue === true ? [...value, state] : value.filter(item => item !== state))} />
              {state.replaceAll("_", " ")}
            </label>)}
          </fieldset>
        ) : <SimpleSelect className="text-sm! font-normal!" ariaLabel={label} value={String(value)} onValueChange={set}
          options={states.map(state => ({ value: state, label: field === "email_marketing_state" && state === "subscribed" ? "Yes" : state.replaceAll("_", " ") }))} />
      ) : field === "tax_exempt" ? (
        <SimpleSelect className="text-sm! font-normal!" ariaLabel={label} value={String(value)} onValueChange={next => set(next === "true")}
          options={[{ value: "true", label: "Yes" }, { value: "false", label: "No" }]} />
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
    <div className={depth === 1 ? "min-w-0 space-y-3" : "min-w-0 space-y-3 border-l border-line pl-3"}>
      <label className="flex items-center gap-2 text-sm">
        Match
        <SimpleSelect className="w-auto" ariaLabel="Match" value={query.combinator}
          onValueChange={value => change({ ...query, combinator: value === "any" ? "any" : "all" })}
          options={[{ value: "all", label: "all" }, { value: "any", label: "any" }]} />
        of these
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
          <Button type="button" variant="secondary" size="sm" onClick={() => update([...predicates, group(newRule("tag"))])}>Add condition group</Button>
        )}
      </div>
    </div>
  );
}
