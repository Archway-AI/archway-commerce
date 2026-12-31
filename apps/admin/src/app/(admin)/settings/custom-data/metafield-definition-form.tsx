"use client";

import { TaxonomyPicker } from "../../../../components/taxonomy-picker.tsx";
import { StandardDefinition } from "./standard-definition.tsx";
import { expandDetails } from "../../../../components/expand-details.ts";
import { Disclosure } from "@archwayai/ui/ui";
import { CheckboxRow } from "../../../../components/settings-kit.tsx";
import { typeLabel, fieldWriteAction } from "../../../../lib/custom-data.ts";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useRef, type FormEvent } from "react";
import { Field, NoticeBanner, SectionCard, inputClass, secondaryButton } from "../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import { fieldError, type SettingsRetry } from "../../../../lib/settings-write.ts";
import {
  LIST_VALIDATION_FIELDS, TYPE_GROUPS, VALIDATION_FIELDS, buildValidations, canBeList, categoryConstraints, isAppMetafield, splitType, validationToText,
  type DefinitionOwner, type MetafieldDefinitionView, type StandardMetafieldTemplateView,
} from "../../../../lib/custom-data.ts";
import { DeleteDefinition } from "./definition-actions.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import { SettingsSelect } from "../../../../components/settings-select.tsx";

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
  const [storefront, setStorefront] = useState(initial ? initial.access.storefront === "PUBLIC_READ" : owner.type !== "ORDER" && owner.type !== "CUSTOMER");
  const [unique, setUnique] = useState(initial?.uniqueValues ?? false);
  const [pin, setPin] = useState(false);
  const reserved = !editing && !template && templates.find(t => t.namespace === namespace.trim() && t.key === key.trim());

  const form = useRef<HTMLFormElement>(null);
  const snapshot = { name, namespace, key, description, base, list, typed, storefront, unique, pin, categoryIds };
  const [saved, remember] = useState(snapshot);
  const dirty = JSON.stringify(snapshot) !== JSON.stringify(saved);
  function discard() {
    setName(saved.name); setNamespace(saved.namespace); setKey(saved.key); setDescription(saved.description);
    setBase(saved.base); setList(saved.list); setTyped(saved.typed); setStorefront(saved.storefront);
    setCategoryIds(saved.categoryIds); setUnique(saved.unique); setPin(saved.pin); setKeyTouched(editing);
  }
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
  const advanced = fields.filter(f => f.name === "regex" || f.name === "choices");
  const validationField = (f: typeof fields[number]) => (
    <Field key={f.name} label={f.label} htmlFor={`md-v-${f.name}`} hint={f.hint} error={validationError(f.name)}>
      {f.lines ? (
        <textarea id={`md-v-${f.name}`} rows={3} className={inputClass} placeholder="No rule" value={typed[f.name] ?? ""} onChange={(e) => setTyped({ ...typed, [f.name]: e.target.value })} />
      ) : (
        <input id={`md-v-${f.name}`} className={inputClass} placeholder="No rule" value={typed[f.name] ?? ""} onChange={(e) => setTyped({ ...typed, [f.name]: e.target.value })} />
      )}
    </Field>
  );
  const listPath = `/settings/custom-data/metafields/${owner.slug}`;

  const picker = !editing && templates.length > 0 && (
    <SectionCard>
      <Field label="Definition template" htmlFor="md-template" hint={`Choose a standard definition for ${owner.plural.toLowerCase()} or create your own.`}>
        <NativeSelect className={inputClass} id="md-template" value={templateId} disabled={busy || readOnly}
          onChange={event => { setTemplateId(event.target.value); setNotice(null); }}>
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
    const prior = initial && { ...initial, access: { storefront: initial.access.storefront }, capabilities: { uniqueValues: { enabled: initial.uniqueValues } } };
    const patch = Object.fromEntries(Object.entries(definition).filter(([key, value]) =>
      !prior || JSON.stringify(value) !== JSON.stringify(prior[key as keyof typeof prior])));
    const result = editing
      ? await run(`/metafield-definitions/${initial.id}`, { method: "PATCH", body: { ...patch, expectedVersion: initial.version } }, "Definition saved.")
      : await run("/metafield-definitions", { body: { ...definition, ownerType: owner.type, namespace: namespace.trim(), key: key.trim(), type, pin } });
    if (result.kind === "ok") {
      remember(snapshot);
      if (!editing) router.push(listPath);
    }
  }

  const deletion = editing && canDelete && !locked && (
    <DeleteDefinition
      path={`/metafield-definitions/${initial.id}`}
      version={initial.version}
      name={initial.name}
      details={<dl className="grid grid-cols-2 gap-2 text-sm [&_dt]:text-[13px] [&_dt]:text-muted">
        <dt>Applies to</dt><dd>{owner.label}</dd><dt>Type</dt><dd>{typeLabel(initial.type)}</dd>
        <dt>Field key</dt><dd className="break-all">{initial.namespace}.{initial.key}</dd>
      </dl>}
      after={listPath}
      warning={initial.metafieldsCount > 0 ? `${initial.metafieldsCount} saved ${initial.metafieldsCount === 1 ? "value stops" : "values stop"} showing. The values stay stored.` : "No values are saved for it yet."}
    />
  );
  const custom = (
    <form ref={form} onSubmit={submit} noValidate className="space-y-4 [&_h2]:font-medium [&_label]:text-[13px] [&_p.text-xs]:text-[13px] [&_p.text-muted]:text-dim">
      <fieldset disabled={readOnly} className="space-y-4">
      {readOnly && <p className="text-sm text-muted">You cannot edit these fields.</p>}
      <NoticeBanner notice={notice} />
      <SectionCard title="Definition">
        <div className="space-y-4">
          <Field label="Name" htmlFor="md-name" error={err("name")}>
            <input id="md-name" className={inputClass} value={name} maxLength={255} onChange={(e) => { setName(e.target.value); if (!keyTouched) setKey(slugOf(e.target.value)); }} />
          </Field>
          <Disclosure ref={expandDetails(!!(reserved || err("key") || err("namespace")))} className="text-sm" summary="For developers">
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <Field label="Namespace" htmlFor="md-namespace" hint={editing ? "The namespace and key cannot change." : "Groups related definitions, such as custom."} error={err("namespace")}>
              <input id="md-namespace" className={inputClass} value={namespace} disabled={editing} onChange={(e) => setNamespace(e.target.value)} />
            </Field>
            <Field label="Key" htmlFor="md-key" error={reserved ? `This key is reserved. Choose ${reserved.name} under Definition template.` : err("key")}>
              <input id="md-key" className={inputClass} value={key} disabled={editing} onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} />
            </Field>
          </div>
          </Disclosure>
          <Field label="Description" htmlFor="md-description" hint="Shown to staff under the field." error={err("description")}>
            <textarea id="md-description" rows={1} className={inputClass} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 [&_button:disabled]:text-fg [&_button:disabled]:opacity-100">
          <Field label="Type" htmlFor="md-type" error={err("type")}>
            <SettingsSelect id="md-type" value={base} disabled={editing} onValueChange={(selected) => { setBase(selected); if (!canBeList(selected)) setList(false); setTyped({}); }}>
              {editing ? <option value={base}>{typeLabel(base)}</option> : TYPE_GROUPS.map((g) => (
                <optgroup key={g.group} label={g.group}>{g.types.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</optgroup>
              ))}
            </SettingsSelect>
          </Field>
          {(editing || canBeList(base)) && (
            <Field label="Values" htmlFor="md-list">
              <SettingsSelect id="md-list" value={list ? "many" : "one"} disabled={editing} onValueChange={value => setList(value === "many")}>
                <option value="one">One value</option>
                <option value="many">List of values</option>
              </SettingsSelect>
            </Field>
          )}
        </div>
        {editing && <p className="text-[13px] text-dim">The type cannot change.</p>}
      </SectionCard>

      {fields.length > 0 && (
        <SectionCard title="Validation">
          <div className="grid gap-4 sm:grid-cols-2">
            {fields.filter(f => !advanced.includes(f)).map(validationField)}
          </div>
          <p className="text-[13px] text-muted">A value that breaks a rule is refused when saved.</p>
          {advanced.length > 0 && <Disclosure summary="More" openOnError ref={expandDetails(advanced.some(f => !!validationError(f.name)))}>
            <div className="space-y-3 py-3">{advanced.map(validationField)}</div>
          </Disclosure>}
          {errors.some((x) => x.field?.includes("validations") && !validationAt(x)) && <p role="alert" className="mt-3 text-xs text-danger">{errors.find((x) => x.field?.includes("validations") && !validationAt(x))?.message}</p>}
        </SectionCard>
      )}

      <SectionCard title="Access and options">
        <div className="space-y-3">
          {owner.type === "ORDER" || owner.type === "CUSTOMER" ? <p className="text-sm">{owner.label} fields are private.</p> :
            <CheckboxRow id="md-storefront" checked={storefront} onChange={setStorefront} label="The online store can read this field" />}
          {!list && owner.type !== "ORDER" && <CheckboxRow id="md-unique" checked={unique} onChange={setUnique} label={`No two ${owner.type === "SHOP" ? "items" : owner.plural.toLowerCase()} can hold the same value`} />}
          {err("capabilities") && <p role="alert" className="text-xs text-danger">{err("capabilities")}</p>}
          {!editing && owner.type !== "SHOP" && <CheckboxRow id="md-pin" checked={pin} onChange={setPin} label="Add this field to the end of the pinned list" />}
          {editing && owner.type !== "SHOP" && <fieldset disabled={!canDelete || busy || dirty}>
            <CheckboxRow id="md-pin" checked={initial.pinnedPosition != null}
              label={initial.pinnedPosition === 1 ? `Show this field first on the ${owner.label.toLowerCase()} page` : "Show this field with pinned fields"}
              help={dirty ? "Save or discard your changes before changing the pin." : initial.pinnedPosition == null
                ? "Not pinned. Pinning adds this field to the end of the pinned list immediately."
                : `Pinned at position ${initial.pinnedPosition}. Unpinning takes effect immediately.`}
              onChange={checked => void run(`/metafield-definitions/${initial.id}/${checked ? "pin" : "unpin"}`, { body: { expectedVersion: initial.version } })} />
          </fieldset>}
          {err("pin") && <p role="alert" className="text-xs text-danger">{err("pin")}</p>}
        </div>
      </SectionCard>
      {owner.type === "PRODUCT" && (
        <SectionCard title="Product categories" description="Leave this empty for all products. Select each category and subcategory where this field should appear.">
          <Field label="Applies to" htmlFor="md-categories" error={err("constraints") ?? err("constraintsUpdates")}>
            <TaxonomyPicker id="md-categories" multiple values={categoryIds} onChange={setCategoryIds} disabled={busy || readOnly} />
          </Field>
        </SectionCard>
      )}
      </fieldset>

      {readOnly && deletion && <TitleSlot>{deletion}</TitleSlot>}
      {!readOnly && <SaveBar alwaysVisible dirty={dirty} disabled={!!reserved} saving={busy} onSave={() => form.current?.requestSubmit()} onDiscard={discard}
        saveLabel={editing ? "Save" : "Add definition"} action={fieldWriteAction(editing)} secondary={<>
        {deletion}
        {!editing && <Link href={listPath} className={secondaryButton}>Cancel</Link>}
        </>} />}
    </form>
  );
  return <>{picker}{custom}</>;
}
