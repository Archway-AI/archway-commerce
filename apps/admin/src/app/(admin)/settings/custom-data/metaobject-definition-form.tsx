"use client";

import { Checkbox, Disclosure } from "@archwayai/ui/ui";
import { EditorPanel } from "../../../../components/editor-panel.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Field, NoticeBanner, dangerButton, inputClass, primaryButton, secondaryButton } from "../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import { fieldError } from "../../../../lib/settings-write.ts";
import {
  LIST_VALIDATION_FIELDS, TYPE_GROUPS, VALIDATION_FIELDS, buildValidations, canBeList, splitType, validationToText,
  type FieldDefinitionView, type MetaobjectDefinitionView,
} from "../../../../lib/custom-data.ts";
import { DeleteDefinition } from "./definition-actions.tsx";
import { SettingsSelect } from "../../../../components/settings-select.tsx";

type Row = { id: number; key: string; name: string; type: string; required: boolean; description: string; typed: Record<string, string>; stored: { name: string; value: string }[]; existing: boolean };

const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

function rowFrom(f: FieldDefinitionView | undefined, id: number): Row {
  const { base, list } = splitType(f?.type ?? "single_line_text_field");
  const shown = [...(VALIDATION_FIELDS[base] ?? []), ...(list ? LIST_VALIDATION_FIELDS : [])];
  const typed: Record<string, string> = {};
  for (const v of f?.validations ?? []) {
    const field = shown.find((x) => x.name === v.name);
    if (field) typed[v.name] = validationToText(field, v.value);
  }
  return { id, key: f?.key ?? "", name: f?.name ?? "", type: f?.type ?? "single_line_text_field", required: f?.required ?? false, description: f?.description ?? "", typed, stored: f?.validations ?? [], existing: f !== undefined };
}

function Toggle({ id, checked, onChange, label, disabled }: { id: string; checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <label className="flex items-center gap-2 text-sm">
    <Checkbox id={id} checked={checked} disabled={!!disabled} onCheckedChange={v => onChange(v === true)} />{label}
  </label>;
}

export function MetaobjectDefinitionForm({ initial, back }: { initial?: MetaobjectDefinitionView; back?: string }) {
  const router = useRouter();
  const { run, busy, notice, errors } = useSettingsWrite();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const editing = initial !== undefined;
  const [type, setType] = useState(initial?.type ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [rows, setRows] = useState<Row[]>(() => (initial?.fieldDefinitions.length ? initial.fieldDefinitions.map(rowFrom) : [rowFrom(undefined, 0)]));
  const [displayId, setDisplayId] = useState(rows.find(r => r.key === initial?.displayNameKey)?.id);
  const displayKey = rows.find(r => r.id === displayId)?.key.trim() ?? "";
  const [storefront, setStorefront] = useState(initial ? initial.access.storefront === "PUBLIC_READ" : true);
  const [publishable, setPublishable] = useState(initial?.publishable ?? true);
  const err = (field: string) => fieldError(errors, field);
  // The engine names a field by its place in the list that was sent: the element right after "fieldDefinitions".
  const rowError = (index: number) => errors.find((e) => {
    const path = (e.field ?? []).map(String);
    const at = path.indexOf("fieldDefinitions");
    return at >= 0 && path[at + 1] === String(index);
  })?.message ?? null;
  const drafts = initial?.draftEntriesCount ?? 0;
  const goesLive = editing && initial.publishable && !publishable && drafts > 0;
  const [confirmLive, setConfirmLive] = useState(false);
  const patch = (id: number, change: Partial<Row>) => setRows((all) => all.map((r) => (r.id === id ? { ...r, ...change } : r)));
  const draft = JSON.stringify({ type, name, description, rows, displayId, storefront, publishable });
  const [saved, setSaved] = useState(draft);
  const listPath = back ?? "/settings/custom-data";
  const [expanded, setExpanded] = useState<number[]>(editing ? [] : [0]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    // Turning drafts off publishes the drafts that exist: ask first, naming how many.
    if (goesLive && !confirmLive) { setConfirmLive(true); return; }
    const fieldDefinitions = rows.map((r) => ({
      key: r.key.trim(), name: r.name.trim() || r.key.trim(), type: r.type, required: r.required, description: r.description.trim() || null,
      validations: buildValidations(r.type, r.typed, r.stored),
    }));
    const definition = {
      name: name.trim(), description: description.trim() || null, displayNameKey: displayKey || null, fieldDefinitions,
      access: { storefront: storefront ? "PUBLIC_READ" : "NONE" }, capabilities: { publishable: { enabled: publishable } },
    };
    const result = editing
      ? await run(`/metaobject-definitions/${initial.id}`, { method: "PATCH", body: { ...definition, expectedVersion: initial.version } }, "Definition saved.")
      : await run("/metaobject-definitions", { body: { ...definition, type: type.trim() } });
    if (result.kind === "ok") { setSaved(draft); if (!editing) router.push(listPath); }
  }

  return (
    <EditorPanel title={initial ? `Edit ${initial.name}` : "New content type"} back={listPath} dirty={saved !== draft} busy={busy || confirmingDelete}
      footer={
        <div className="flex gap-2">
          <Link href={listPath} className={secondaryButton}>Cancel</Link>
          <button form="definition-form" type="submit" disabled={busy} className={primaryButton}>{busy ? "Saving…" : "Save"}</button>
        </div>
      }
    >
    <form id="definition-form" onSubmit={submit} className="space-y-4" noValidate>
      <NoticeBanner notice={notice} />

        <div className="space-y-4">
          <Field label="Name" htmlFor="mo-name" error={err("name")}>
            <input id="mo-name" className={inputClass} value={name} onChange={(e) => { setName(e.target.value); if (!editing && (type === "" || type === slugOf(name))) setType(slugOf(e.target.value)); }} />
          </Field>
          {!editing && <Field label="Type" htmlFor="mo-type" hint={editing ? "The type cannot change." : "Lowercase letters, digits, hyphens and underscores. It identifies the content type."} error={err("type")}>
            <input id="mo-type" className={inputClass} value={type} disabled={editing} onChange={(e) => setType(e.target.value)} />
          </Field>}
          <Field label="Description" htmlFor="mo-description" error={err("description")}>
            <textarea id="mo-description" rows={2} className={inputClass} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>


      <h3 className="text-sm font-medium">Fields</h3>
      <p className="text-xs text-muted">A field’s type cannot change after it is saved.</p>
        <ul className="space-y-4">
          {rows.map((r, index) => {
            const { base, list } = splitType(r.type);
            const validationFields = [...(VALIDATION_FIELDS[base] ?? []), ...(list ? LIST_VALIDATION_FIELDS : [])];
            const collapsed = !expanded.includes(r.id) && r.key.trim() && !rowError(index);
            if (collapsed) return <li key={r.id}>
              <button type="button" className="flex w-full items-center justify-between gap-2 border-b border-line py-2 text-left text-sm"
                onClick={() => setExpanded(ids => [...ids, r.id])}>
                <span>{r.name || r.key}{r.required && " *"}</span>
                <span className="text-[13px] text-fg">{list && "List · "}{TYPE_GROUPS.flatMap(group => group.types).find(t => t.value === base)?.label ?? base}</span>
              </button>
            </li>;
            return (
              <li key={r.id} className="space-y-3 rounded-[var(--radius-md)] border border-line bg-bg p-3" aria-label={`Field ${index + 1}`}>
                <div className="grid gap-3 grid-cols-1">
                  <Field label="Field name" htmlFor={`mo-f-name-${r.id}`}>
                    <input id={`mo-f-name-${r.id}`} className={inputClass} value={r.name} onChange={(e) => patch(r.id, { name: e.target.value, ...(r.existing || r.key !== slugOf(r.name) ? {} : { key: slugOf(e.target.value) }) })} />
                  </Field>
                  <Field label="Key" htmlFor={`mo-f-key-${r.id}`}>
                    <input id={`mo-f-key-${r.id}`} className={inputClass} value={r.key} disabled={r.existing} onChange={(e) => patch(r.id, { key: e.target.value })} />
                  </Field>
                  <Field label="Type" htmlFor={`mo-f-type-${r.id}`}>
                    <SettingsSelect id={`mo-f-type-${r.id}`} value={base} disabled={r.existing} onValueChange={(selected) => patch(r.id, { type: list && canBeList(selected) ? `list.${selected}` : selected, typed: {} })}>
                      {TYPE_GROUPS.map((g) => <optgroup key={g.group} label={g.group}>{g.types.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</optgroup>)}
                    </SettingsSelect>
                  </Field>
                </div>
                <Field label="Description" htmlFor={`mo-f-desc-${r.id}`}>
                  <input id={`mo-f-desc-${r.id}`} className={inputClass} value={r.description} onChange={(e) => patch(r.id, { description: e.target.value })} />
                </Field>
                <div className="flex flex-wrap items-center gap-4">
                  <Toggle id={`mo-f-req-${r.id}`} checked={r.required} onChange={(v) => patch(r.id, { required: v })} label="Required" />
                  {canBeList(base) && <Toggle id={`mo-f-list-${r.id}`} checked={list} disabled={r.existing} onChange={(v) => patch(r.id, { type: v ? `list.${base}` : base, typed: {} })} label="List of values" />}
                  <button type="button" onClick={() => { if (displayId === r.id) setDisplayId(undefined); setRows((all) => all.filter((x) => x.id !== r.id)); }} className={`${dangerButton} ml-auto`} aria-label={`Remove field ${r.name || index + 1}`}>Remove field</button>
                </div>
                {validationFields.length > 0 && (
                  <Disclosure className="text-sm" summary="Validation" openOnError>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      {validationFields.map((f) => (
                        <Field key={f.name} label={f.label} htmlFor={`mo-f-${r.id}-${f.name}`} hint={f.hint}>
                          {f.lines
                            ? <textarea id={`mo-f-${r.id}-${f.name}`} rows={3} className={inputClass} value={r.typed[f.name] ?? ""} onChange={(e) => patch(r.id, { typed: { ...r.typed, [f.name]: e.target.value } })} />
                            : <input id={`mo-f-${r.id}-${f.name}`} className={inputClass} value={r.typed[f.name] ?? ""} onChange={(e) => patch(r.id, { typed: { ...r.typed, [f.name]: e.target.value } })} />}
                        </Field>
                      ))}
                    </div>
                  </Disclosure>
                )}
                <button type="button" className={secondaryButton} disabled={!r.key.trim() || !!rowError(index)}
                  onClick={() => setExpanded(ids => ids.filter(id => id !== r.id))}>Done</button>
                {rowError(index) && <p role="alert" className="text-xs text-danger">{rowError(index)}</p>}
              </li>
            );
          })}
        </ul>
        <button type="button" onClick={() => {
          const id = (rows.at(-1)?.id ?? -1) + 1;
          setRows(all => [...all, rowFrom(undefined, id)]);
          setExpanded(ids => [...ids, id]);
        }} className={`${secondaryButton} mt-3 w-full`}>Add field</button>
        <div className="mt-4 max-w-sm">
          <Field label="Display name" htmlFor="mo-display" hint="Entries are listed by the value of this field." error={err("displayNameKey")}>
            <SettingsSelect id="mo-display" value={displayKey} onValueChange={(selected) => setDisplayId(selected ? rows.find(r => r.key.trim() === selected)?.id : undefined)}>
              <option value="">Handle</option>
              {rows.filter((r) => r.key.trim()).map((r) => <option key={r.id} value={r.key.trim()}>{r.name || r.key}</option>)}
            </SettingsSelect>
          </Field>
        </div>



        <div className="space-y-3">
          <Toggle id="mo-storefront" checked={storefront} onChange={setStorefront} label="Show in the store" />
          <Toggle id="mo-publishable" checked={publishable} onChange={(v) => { setPublishable(v); setConfirmLive(false); }} label="Allow draft entries" />
          {goesLive && confirmLive && (
            <div role="alert" className="banner banner-warn">
              <p className="text-sm font-medium text-fg">{drafts} draft {drafts === 1 ? "entry goes" : "entries go"} live on your store when you save.</p>
              <p className="mt-0.5 text-xs text-muted">Without active and draft status every entry is active. Press Save again to confirm, or turn the option back on.</p>
            </div>
          )}
          {err("capabilities") && <p role="alert" className="text-xs text-danger">{err("capabilities")}</p>}
        </div>


      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {editing && (
            <DeleteDefinition
              onConfirmingChange={setConfirmingDelete}
              path={`/metaobject-definitions/${initial.id}`}
              version={initial.version}
              name={initial.name}
              after={listPath}
              warning={initial.entriesCount > 0 ? `It has ${initial.entriesCount} ${initial.entriesCount === 1 ? "entry" : "entries"}. Delete those first.` : "It has no entries."}
            />
          )}
        </div>
      </div>
    </form>
    </EditorPanel>
  );
}
