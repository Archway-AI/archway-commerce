"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { Field, NoticeBanner, SectionCard, Toggle, inputClass, primaryButton, secondaryButton } from "../../../../components/settings-screen.tsx";
import { TaxonomyPicker } from "../../../../components/taxonomy-picker.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import { fieldError, type SettingsRetry } from "../../../../lib/settings-write.ts";
import {
  LIST_VALIDATION_FIELDS, TYPE_GROUPS, VALIDATION_FIELDS, buildValidations, canBeList, categoryConstraints, isAppMetafield, splitType, validationToText,
  type DefinitionOwner, type MetafieldDefinitionView, type StandardMetafieldTemplateView,
} from "../../../../lib/custom-data.ts";
import { DeleteDefinition } from "./definition-actions.tsx";
import { StandardDefinition } from "./standard-definition.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

export function MetafieldDefinitionForm({ owner, initial, editable, canDelete = false, templates = [] }: {
  owner: DefinitionOwner; initial?: MetafieldDefinitionView; editable: boolean; canDelete?: boolean; templates?: StandardMetafieldTemplateView[];
}) {
  const router = useRouter();
  const retry = useRef<SettingsRetry["current"]>(null);
  const write = useSettingsWrite(retry);
  const { run, busy, notice, setNotice } = write;
  const errors = notice?.kind === "error" ? write.errors : [];
  const editing = initial !== undefined;
  const locked = editing && (isAppMetafield(initial) || initial.access.admin !== "MERCHANT_READ_WRITE");
  const readOnly = !editable || locked;
  const start = splitType(initial?.type ?? "single_line_text_field");
  const [templateId, setTemplateId] = useState("");
  const template = !editing ? templates.find(t => t.id === templateId) : undefined;
  const standard = initial?.standardTemplateId ? initial : template;

  const [name, setName] = useState(initial?.name ?? "");
  const [namespace, setNamespace] = useState(initial?.namespace ?? "custom");
  const [key, setKey] = useState(initial?.key ?? "");
  const [keyTouched, setKeyTouched] = useState(editing);
  const [description, setDescription] = useState(initial?.description ?? "");
  const [base, setBase] = useState(start.base);
  const [list, setList] = useState(start.list);
  const [typed, setTyped] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    const fields = [...(VALIDATION_FIELDS[start.base] ?? []), ...LIST_VALIDATION_FIELDS];
    for (const v of initial?.validations ?? []) {
      const f = fields.find((x) => x.name === v.name);
      if (f) out[v.name] = validationToText(f, v.value);
    }
    return out;
  });
  const [categoryIds, setCategoryIds] = useState(() => [...new Set(initial?.categoryIds ?? [])]);
  const [storefront, setStorefront] = useState(initial ? initial.access.storefront === "PUBLIC_READ" : owner.type !== "CUSTOMER");
  const [unique, setUnique] = useState(initial?.uniqueValues ?? false);
  const [pin, setPin] = useState(false);
  const reserved = !editing && !template && templates.find(t => t.namespace === namespace.trim() && t.key === key.trim());

  const type = list && canBeList(base) ? `list.${base}` : base;
  const fields = [...(VALIDATION_FIELDS[base] ?? []), ...(list && canBeList(base) ? LIST_VALIDATION_FIELDS : [])];
  const err = (field: string) => fieldError(errors, field);
  // The engine names a validation by its place in the list that was sent, so the form maps that place back to the box it came from.
  const sent = buildValidations(type, typed, initial?.validations ?? []);
  const validationAt = (e: { field: (string | number)[] | null }) => {
    const at = e.field?.findIndex((part) => String(part) === "validations") ?? -1;
    return at >= 0 && e.field?.[at + 1] !== undefined ? sent[Number(e.field[at + 1])]?.name ?? null : null;
  };
  const validationError = (name: string) => errors.find((e) => validationAt(e) === name)?.message ?? null;
  const listPath = `/settings/custom-data/metafields/${owner.slug}`;

  const picker = !editing && templates.length > 0 && (
    <SectionCard>
      <Field label="Definition template" htmlFor="md-template" hint={`Choose a standard definition for ${owner.plural.toLowerCase()} or create your own.`}>
        <NativeSelect id="md-template" value={templateId} disabled={busy || readOnly} className={inputClass}
          onChange={e => { setTemplateId(e.target.value); setNotice(null); }}>
          <option value="">Custom definition</option>
          <optgroup label="Standard definitions">
            {templates.map(t => <option key={t.id} value={t.id}>{t.name}{t.activated ? " (active)" : t.existingDefinitionId ? " (key in use)" : ""}</option>)}
          </optgroup>
        </NativeSelect>
      </Field>
    </SectionCard>
  );

  if (standard) {
    return (
      <>
        {picker}
        <StandardDefinition key={standard.id} definition={standard} owner={owner} readOnly={readOnly} write={write} />
      </>
    );
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (readOnly || busy || reserved) return;
    const definition = {
      ...(owner.type === "PRODUCT" ? categoryConstraints(categoryIds, initial ? initial.categoryIds ?? [] : undefined) : {}),
      name: name.trim(),
      description: description.trim() || null,
      validations: buildValidations(type, typed, initial?.validations ?? []),
      access: { storefront: storefront ? "PUBLIC_READ" : "NONE" },
      capabilities: { uniqueValues: { enabled: unique && !list } },
    };
    const result = editing
      ? await run(`/metafield-definitions/${initial.id}`, { method: "PATCH", body: { ...definition, expectedVersion: initial.version, ownerType: owner.type, namespace: initial.namespace, key: initial.key, type: initial.type } }, "Definition saved.")
      : await run("/metafield-definitions", { body: { ...definition, ownerType: owner.type, namespace: namespace.trim(), key: key.trim(), type, pin } });
    if (result.kind === "ok" && !editing) router.push(listPath);
  }

  const custom = (
    <form onSubmit={submit} noValidate className="space-y-4">
      <fieldset disabled={readOnly} className="space-y-4">
      {readOnly && <p className="text-sm text-muted">You cannot edit these fields.</p>}
      <NoticeBanner notice={notice} />
      <SectionCard title="Definition">
        <div className="space-y-4">
          <Field label="Name" htmlFor="md-name" error={err("name")}>
            <input id="md-name" className={inputClass} value={name} maxLength={255} onChange={(e) => { setName(e.target.value); if (!keyTouched) setKey(slugOf(e.target.value)); }} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Namespace" htmlFor="md-namespace" hint={editing ? "The namespace and key cannot change." : "Groups related definitions, such as custom."} error={err("namespace")}>
              <input id="md-namespace" className={inputClass} value={namespace} disabled={editing} onChange={(e) => setNamespace(e.target.value)} />
            </Field>
            <Field label="Key" htmlFor="md-key" error={reserved ? `This key is reserved. Choose ${reserved.name} under Definition template.` : err("key")}>
              <input id="md-key" className={inputClass} value={key} disabled={editing} onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} />
            </Field>
          </div>
          <Field label="Description" htmlFor="md-description" hint="Shown to staff under the field." error={err("description")}>
            <textarea id="md-description" rows={2} className={inputClass} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>
      </SectionCard>

      <SectionCard title="Type" description={editing ? "The type of a definition cannot change after it is created." : undefined}>
        <div className="space-y-4">
          <Field label="Type" htmlFor="md-type" error={err("type")}>
            <NativeSelect id="md-type" className={inputClass} value={base} disabled={editing} onChange={(e) => { setBase(e.target.value); if (!canBeList(e.target.value)) setList(false); setTyped({}); }}>
              {TYPE_GROUPS.map((g) => (
                <optgroup key={g.group} label={g.group}>{g.types.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</optgroup>
              ))}
            </NativeSelect>
          </Field>
          {canBeList(base) && (
            <fieldset disabled={editing} className="space-y-1">
              <legend className="text-xs font-medium text-fg">Values</legend>
              <label className="flex items-center gap-2 text-sm text-fg"><input type="radio" name="md-list" checked={!list} onChange={() => setList(false)} /> One value</label>
              <label className="flex items-center gap-2 text-sm text-fg"><input type="radio" name="md-list" checked={list} onChange={() => setList(true)} /> List of values</label>
            </fieldset>
          )}
        </div>
      </SectionCard>

      {fields.length > 0 && (
        <SectionCard title="Validation" description="Values that break a rule are refused when they are saved. Leave a box empty for no rule.">
          <div className="grid gap-4 sm:grid-cols-2">
            {fields.map((f) => (
              <Field key={f.name} label={f.label} htmlFor={`md-v-${f.name}`} hint={f.hint} error={validationError(f.name)}>
                {f.lines ? (
                  <textarea id={`md-v-${f.name}`} rows={3} className={inputClass} value={typed[f.name] ?? ""} onChange={(e) => setTyped({ ...typed, [f.name]: e.target.value })} />
                ) : (
                  <input id={`md-v-${f.name}`} className={inputClass} value={typed[f.name] ?? ""} onChange={(e) => setTyped({ ...typed, [f.name]: e.target.value })} />
                )}
              </Field>
            ))}
          </div>
          {errors.some((x) => x.field?.includes("validations") && !validationAt(x)) && <p role="alert" className="mt-3 text-xs text-danger">{errors.find((x) => x.field?.includes("validations") && !validationAt(x))?.message}</p>}
        </SectionCard>
      )}

      {owner.type === "PRODUCT" && (
        <SectionCard title="Product categories" description="Leave this empty for all products. Select each category and subcategory where this field should appear.">
          <Field label="Applies to" htmlFor="md-categories" error={err("constraints") ?? err("constraintsUpdates")}>
            <TaxonomyPicker id="md-categories" multiple values={categoryIds} onChange={setCategoryIds} disabled={busy || readOnly} />
          </Field>
        </SectionCard>
      )}

      <SectionCard title="Access and options">
        <div className="space-y-3">
          {owner.type !== "CUSTOMER" && <Toggle id="md-storefront" checked={storefront} onChange={setStorefront} label="Storefront access: the online store can read this field" />}
          {!list && <Toggle id="md-unique" checked={unique} onChange={setUnique} label="Unique values: no two items can hold the same value" />}
          {err("capabilities") && <p role="alert" className="text-xs text-danger">{err("capabilities")}</p>}
          {!editing && owner.type !== "SHOP" && <Toggle id="md-pin" checked={pin} onChange={setPin} label="Add this field to the end of the pinned list" />}
          {err("pin") && <p role="alert" className="text-xs text-danger">{err("pin")}</p>}
        </div>
      </SectionCard>
      </fieldset>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {editing && canDelete && !locked && (
            <DeleteDefinition
              path={`/metafield-definitions/${initial.id}`}
              version={initial.version}
              name={initial.name}
              after={listPath}
              warning={initial.metafieldsCount > 0 ? `${initial.metafieldsCount} saved ${initial.metafieldsCount === 1 ? "value stops" : "values stop"} showing. The values stay stored.` : "No values are saved for it yet."}
            />
          )}
        </div>
        <div className="flex gap-2">
          <Link href={listPath} className={secondaryButton}>Cancel</Link>
          <button type="submit" disabled={readOnly || busy || Boolean(reserved)} className={primaryButton}>{busy ? "Saving…" : editing ? "Save" : "Add definition"}</button>
        </div>
      </div>
    </form>
  );
  return <>{picker}{custom}</>;
}
