"use client";

import { ChevronDown } from "lucide-react";
import { Checkbox } from "../../../components/ui/checkbox.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import {
  ACCESS_CHOICES,
  PERMISSION_GROUPS,
  ROLE_PRESETS,
  SENSITIVE_ROWS,
  groupScopes,
  groupSelectionCount,
  toggleScope,
  type AccessChoice,
  type PermissionGroup,
  type Scope,
} from "../../../lib/staff-roles.ts";

const LABEL = "mb-1 block text-xs font-medium text-fg";

/** A staff member's access: a role preset, or custom scopes grouped hierarchically with selected counts. */
export function AccessEditor({
  choice,
  scopes,
  onChange,
  disabled,
}: {
  choice: AccessChoice;
  scopes: readonly Scope[];
  onChange: (choice: AccessChoice, scopes: Scope[]) => void;
  disabled?: boolean | undefined;
}) {
  const shown: readonly Scope[] = choice === "custom" ? scopes : ROLE_PRESETS[choice].scopes;
  const editable = choice === "custom" && !disabled;
  const fullStaff = choice !== "custom" && ROLE_PRESETS[choice].permissionMode === "legacy_all";
  const pick = (next: string) => {
    const value = next as AccessChoice;
    onChange(value, value === "custom" ? [...shown] : [...ROLE_PRESETS[value].scopes]);
  };
  const tick = (scope: Scope, on: boolean) => onChange("custom", toggleScope(shown, scope, on));
  const toggleGroup = (group: PermissionGroup, on: boolean) => {
    const gScopes = groupScopes(group);
    const next = new Set(shown);
    for (const s of gScopes) {
      if (on) next.add(s);
      else next.delete(s);
    }
    onChange("custom", [...next]);
  };

  const box = (scope: Scope, label: string) => (
    <Checkbox
      aria-label={label}
      checked={fullStaff || shown.includes(scope)}
      disabled={!editable}
      onCheckedChange={(v) => tick(scope, v === true)}
      data-scope={scope}
    />
  );

  return (
    <div className="space-y-3" data-testid="access-editor">
      <div>
        <span className={LABEL}>Access</span>
        <SimpleSelect ariaLabel="Access" value={choice} onValueChange={pick} disabled={disabled} options={ACCESS_CHOICES.map((c) => ({ value: c.value, label: c.label }))} />
        <p className="mt-1 text-xs text-muted">
          {fullStaff
            ? "Every store area staff can reach today. Owner-only settings stay with owners."
            : choice === "custom"
              ? "Tick what this person may view or edit. Editing includes viewing."
              : "Limited to the areas below. Choose Custom scopes to adjust them."}
        </p>
      </div>
      <div className="space-y-2" data-testid="scope-grid">
        {PERMISSION_GROUPS.map((group) => {
          const { selected, total } = groupSelectionCount(group, shown, fullStaff);
          const allOn = selected === total;
          return (
            <details key={group.id} open className="group rounded-[var(--radius-md)] border border-line bg-bg">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-semibold text-fg">
                <span className="flex items-center gap-2">
                  <ChevronDown className="size-3.5 text-muted transition-transform group-open:rotate-0 -rotate-90" aria-hidden />
                  <span>{group.label}</span>
                </span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums font-normal text-muted" data-testid={`group-count-${group.id}`}>
                    {selected}/{total}
                  </span>
                  {editable && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        toggleGroup(group, !allOn);
                      }}
                      className="text-[11px] font-medium text-fg underline underline-offset-2"
                    >
                      {allOn ? "Clear" : "Select all"}
                    </button>
                  )}
                </span>
              </summary>
              <div className="relative min-w-0 max-w-full overflow-x-auto border-t border-line px-3 py-1.5 [contain:inline-size]">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-line text-muted">
                      <th scope="col" className="pb-1.5 pr-3 font-medium">Area</th>
                      <th scope="col" className="pb-1.5 pr-3 text-center font-medium">View</th>
                      <th scope="col" className="pb-1.5 text-center font-medium">Edit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {group.rows.map((r) => (
                      <tr key={r.read}>
                        <td className="py-1.5 pr-3 text-fg">{r.label}</td>
                        <td className="py-1.5 pr-3 text-center">{box(r.read, `${r.label}: view`)}</td>
                        <td className="py-1.5 text-center">{r.write ? box(r.write, `${r.label}: edit`) : <span className="text-muted" aria-label="View only">–</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          );
        })}
      </div>
      <div className="space-y-2">
        {SENSITIVE_ROWS.map((r) => (
          <label key={r.scope} className="flex items-start gap-2 text-xs">
            <Checkbox
              aria-label={r.label}
              className="mt-0.5"
              checked={r.staff && shown.includes(r.scope)}
              disabled={!editable || !r.staff}
              onCheckedChange={(v) => tick(r.scope, v === true)}
              data-scope={r.scope}
            />
            <span>
              <span className="font-medium text-fg">{r.label}</span>
              <span className="block text-muted">{r.hint}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
