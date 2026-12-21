"use client";

import { Checkbox } from "../../../components/ui/checkbox.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { ACCESS_CHOICES, RESOURCE_ROWS, ROLE_PRESETS, SENSITIVE_ROWS, toggleScope, type AccessChoice, type Scope } from "../../../lib/staff-roles.ts";

const LABEL = "mb-1 block text-xs font-medium text-fg";

/** A staff member's access: a role preset, or custom scopes ticked per resource. A preset shows its scopes and they cannot be ticked. */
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
      <div className="min-w-0 max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs" data-testid="scope-grid">
          <thead>
            <tr className="border-b border-line text-muted">
              <th scope="col" className="pb-1.5 pr-3 font-medium">Area</th>
              <th scope="col" className="pb-1.5 pr-3 text-center font-medium">View</th>
              <th scope="col" className="pb-1.5 text-center font-medium">Edit</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {RESOURCE_ROWS.map((r) => (
              <tr key={r.read}>
                <td className="py-1.5 pr-3 text-fg">{r.label}</td>
                <td className="py-1.5 pr-3 text-center">{box(r.read, `${r.label}: view`)}</td>
                <td className="py-1.5 text-center">{r.write ? box(r.write, `${r.label}: edit`) : <span className="text-muted" aria-label="View only">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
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
