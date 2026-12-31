"use client";

import { Checkbox } from "@archwayai/ui/ui";
import { SectionCard } from "../../../components/settings-screen.tsx";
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

const LABEL = "mb-1.5 block text-[13px] font-medium text-fg";

/** A staff member's access: a role preset, or custom scopes grouped hierarchically with selected counts. */
export function AccessEditor({
  choice,
  detail = false,
  storeName,
  scopes,
  onChange,
  disabled,
}: {
  choice: AccessChoice;
  detail?: boolean;
  storeName?: string | undefined;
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

  const role = (
      <div>
        <span className={LABEL}>{detail ? "Role" : "Access"}</span>
        <SimpleSelect className="text-sm!" ariaLabel={detail ? "Role" : "Access"} value={choice} onValueChange={pick} disabled={disabled} options={ACCESS_CHOICES.map((c) => ({ value: c.value, label: c.value === "custom" ? "Custom access" : c.label }))} />
        <p className="mt-1 text-xs text-muted">
          {fullStaff
            ? "Every store area staff can reach today. Owner-only settings stay with owners."
            : choice === "custom"
              ? "Tick what this person may view or edit. Editing includes viewing."
              : "Limited to the areas below. Choose Custom access to adjust them."}
          {detail && <> {storeName && <>Access applies only to {storeName}. </>}You can grant only access you have yourself.</>}
        </p>
      </div>
  );
  const sensitive = SENSITIVE_ROWS.filter(row => row.staff);
  const permissions = (
    <>
      <div className="space-y-4" data-testid="scope-grid">
        {PERMISSION_GROUPS.map((group) => {
          const { selected, total } = groupSelectionCount(group, shown, fullStaff);
          const allOn = selected === total;
          return (
            <SectionCard key={group.id} title={({ orders: "Orders", catalog: "Products", customers: "Customers" } as Record<string, string>)[group.id] ?? group.label}
              actions={
                <span className="flex items-center gap-2">
                  <span className="tabular-nums font-normal text-muted" data-testid={`group-count-${group.id}`}>
                    {selected} of {total}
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
              }>
              <div className="settings-rows min-w-0 max-w-full overflow-x-auto">
                <table className="w-full table-fixed border-collapse text-left text-sm [&_th]:py-2 [&_th]:text-xs [&_th]:font-normal">
                  <thead>
                    <tr className="border-b border-line text-muted">
                      <th scope="col" className="pl-4">Area</th>
                      <th scope="col" className="w-16 text-center sm:w-24">View</th>
                      <th scope="col" className="w-16 text-center sm:w-24">Edit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {group.rows.map((r) => (
                      <tr key={r.read}>
                        <td className="py-2.5 pl-4 text-fg">{r.label}</td>
                        <td className="py-2.5 text-center">{box(r.read, `${r.label}: view`)}</td>
                        <td className="py-2.5 text-center">{r.write ? box(r.write, `${r.label}: edit`) : <span className="text-muted" aria-label="View only">–</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SectionCard>
          );
        })}
      </div>
      <SectionCard title="Sensitive actions" actions={
        <span className="tabular-nums font-normal text-muted">
          {sensitive.filter(row => shown.includes(row.scope)).length} of {sensitive.length}
        </span>
      }>
        {SENSITIVE_ROWS.map((r) => (
          <label key={r.scope} className="flex items-start gap-2 text-sm">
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
              <span className="block text-xs text-muted">{r.hint}</span>
            </span>
          </label>
        ))}
      </SectionCard>
    </>
  );

  return (
    <div className="space-y-4" data-testid="access-editor">
      {detail ? <SectionCard title="Access">{role}</SectionCard> : role}
      {permissions}
    </div>
  );
}
