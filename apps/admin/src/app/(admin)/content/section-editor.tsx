"use client";

import { useId, useState, type FormEvent } from "react";
import { SectionRichText } from "./section-rich-text.tsx";
import { ReferencePicker } from "./reference-picker.tsx";
import { callAdminApi } from "@/components/governed-notice.tsx";
import { contentWriteError, type SectionChoice, type SectionDefinition, type SectionReferences } from "@/lib/cms.ts";
import { SidePanel, SelectField } from "@archwayai/ui/ui";

function values(raw: string | undefined): string[] {
  if (!raw) return [];
  const data: unknown = JSON.parse(raw);
  return Array.isArray(data) ? data.filter((v): v is string => typeof v === "string") : [];
}

const referenceTypes = {
  file_reference: "files", product_reference: "products", collection_reference: "collections", metaobject_reference: "faqItems",
} as const;

export function SectionEditor({ initial, definitions, references, onReference, onSave, onClose }: {
  initial: SectionChoice | null; definitions: SectionDefinition[]; references: SectionReferences;
  onReference: (kind: keyof SectionReferences, item: { gid: string; title: string }) => void;
  onSave: (item: SectionChoice) => void; onClose: () => void;
}) {
  const formId = useId();
  const [type, setType] = useState(initial?.typeKey ?? definitions[0]?.type ?? "");
  const [published, setPublished] = useState(initial?.published ?? false);
  const [fields, setFields] = useState(initial?.fields ?? {});
  const [message, setMessage] = useState("");
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const definition = definitions.find(d => d.type === type);
  const change = (key: string, value: string) => setFields(old => ({ ...old, [key]: value }));

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!definition || busy) return;
    setBusy(true);
    setMessage("");
    setConflict(false);
    try {
      const changes = Object.fromEntries(Object.entries(fields)
        .filter(([key, value]) => initial ? value !== initial.fields[key] : value !== "")
        .map(([key, value]) => [key, value || null]));
      const res = await callAdminApi<{ id: string; legacyId: number; handle: string; version: number; userErrors?: { message: string }[] }>(
        `/metaobjects${initial ? "/" + initial.id : ""}`,
        { method: initial ? "PATCH" : "POST", body: { type, fields: changes, ...(!initial || published !== initial.published ? { status: published ? "active" : "draft" } : {}), ...(initial ? { expectedVersion: initial.version } : {}) } },
      );
      if (res.pending) setMessage("Needs approval from an owner.");
      else if (!res.ok || !res.data) {
        const error = contentWriteError(res.status, res.error, res.data?.userErrors);
        setMessage(error.text);
        setConflict(error.kind === "conflict");
      }
      else onSave({ id: res.data.id, gid: `gid://shopify/Metaobject/${res.data.legacyId}`, title: fields.heading || res.data.handle,
        type: definition.name, typeKey: type, fields, published, version: res.data.version });
    } catch { setMessage("Could not save the section. Try again."); }
    finally { setBusy(false); }
  }

  const dirty = type !== (initial?.typeKey ?? definitions[0]?.type ?? "") || published !== (initial?.published ?? false)
    || JSON.stringify(fields) !== JSON.stringify(initial?.fields ?? {});
  return <SidePanel title={initial ? `Edit ${initial.title}` : "Create section"}
    footer={<div className="flex justify-end gap-2">
      <button type="button" className="cms-button" disabled={busy} onClick={onClose}>Discard</button>
      <button form={formId} type="submit" className="cms-primary" disabled={busy || !definition}>{busy ? "Saving…" : "Save section"}</button>
    </div>}
    onClose={() => { if (!busy && (!dirty || window.confirm("Discard unsaved section changes?"))) onClose(); }}>
    <form id={formId} className="space-y-4" onSubmit={save}>
      {initial && <p className="text-muted">Changes to this section apply to every page that uses it.</p>}
      {message && <p role="status" className="banner banner-warn">{message}{conflict && <button type="button" className="ml-2 underline" onClick={() => window.location.reload()}>Reload</button>}</p>}
      <label className="cms-field">Section type<SelectField aria-label="Section type" value={type} disabled={!!initial || busy} onValueChange={value => { setType(value); setFields({}); }}
        options={definitions.map(d => ({ value: d.type, label: d.name }))} /></label>
      <fieldset disabled={busy} className="space-y-3">
        {definition?.fieldDefinitions.map(field => {
          const raw = fields[field.key] ?? "";
          const list = field.type.startsWith("list.");
          const fieldType = field.type.replace(/^list\./, "");
          const ref = referenceTypes[fieldType as keyof typeof referenceTypes];
          let input;
          if (ref) {
            const selected = list ? values(raw) : raw ? [raw] : [];
            const select = (ids: string[]) => change(field.key, list && ids.length ? JSON.stringify(ids) : ids[0] ?? "");
            return <fieldset key={field.key} className="cms-field"><legend>{field.name}</legend>
              <ul>{selected.map(id => {
                const title = references[ref].find(option => option.gid === id)?.title ?? id;
                return <li key={id} className="flex items-center justify-between gap-3 text-sm font-normal"><span className="wrap-anywhere">{title}</span> <button className="shrink-0 text-[13px] font-medium text-muted underline" type="button" aria-label={`Remove ${title}`} onClick={() => select(selected.filter(g => g !== id))}>Remove</button></li>;
              })}</ul>
              <ReferencePicker kind={ref} label={`Choose ${field.name.toLowerCase()}`} excluded={selected} onPick={item => {
                onReference(ref, item);
                select(list ? [...selected, item.gid] : [item.gid]);
              }} />
            </fieldset>;
          } else if (field.type === "rich_text_field") {
            return <SectionRichText key={field.key} name={field.name} raw={raw} required={field.required}
              onChange={value => change(field.key, value)} />;
          } else if (list) {
            input = <textarea rows={4} required={field.required} placeholder="One per line" value={values(raw).join("\n")}
              onChange={e => change(field.key, JSON.stringify(e.target.value.split("\n")))} />;
          } else if (field.type === "multi_line_text_field") {
            input = <textarea rows={3} required={field.required} value={raw} onChange={e => change(field.key, e.target.value)} />;
          } else {
            input = <input type={field.type === "url" ? "url" : field.type === "number_integer" ? "number" : "text"} required={field.required}
              value={raw} onChange={e => change(field.key, e.target.value)} />;
          }
          return <label className="cms-field" key={field.key}><span>{field.name}</span>{input}</label>;
        })}
        <label className="cms-field">Section visibility<SelectField aria-label="Section visibility" value={published ? "Published" : "Draft"} onValueChange={value => setPublished(value === "Published")}
          options={["Draft", "Published"].map(value => ({ label: value, value }))} /></label>
      </fieldset>
    </form>
  </SidePanel>;
}
