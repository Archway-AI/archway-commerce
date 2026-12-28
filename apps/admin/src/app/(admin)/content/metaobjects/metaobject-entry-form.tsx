"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { EditorPanel } from "../../../../components/editor-panel.tsx";
import { requestLeave } from "../../../../components/save-bar.tsx";
import { Button } from "@archwayai/ui/ui";

import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import type { FieldDefinitionView, MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import {
  buildMetaobjectFieldsPayload,
  fieldBaseType,
  fieldInputKind,
  initialFieldDrafts,
  isListFieldType,
  referenceKindForType,
  entryDisplayName,
  type MetaobjectEntryView,
} from "../../../../lib/metaobjects.ts";
import { ReferencePicker } from "../reference-picker.tsx";

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-[13px] text-fg";

function FieldControl({
  field,
  value,
  onChange,
}: {
  field: FieldDefinitionView;
  value: string;
  onChange: (next: string) => void;
}) {
  const id = `mo-field-${field.key}`;
  const kind = fieldInputKind(field.type);
  const base = fieldBaseType(field.type);
  const refKind = referenceKindForType(base);

  if (kind === "list") {
    const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return (
      <div className="space-y-2">
        <textarea
          id={id}
          rows={3}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="One value per line"
          className={`${inputCls} font-mono text-xs`}
        />
        {refKind && (
          <ReferencePicker
            kind={refKind}
            label={`Add ${refKind.slice(0, -1)} reference`}
            excluded={lines}
            onPick={(opt) => onChange([...lines, opt.gid].join("\n"))}
          />
        )}
      </div>
    );
  }

  if (kind === "boolean") {
    return (
      <SimpleSelect
        id={id}
        ariaLabel={field.name}
        value={value}
        onValueChange={onChange}
        options={[
          { value: "", label: "Not set" },
          { value: "true", label: "True" },
          { value: "false", label: "False" },
        ]}
      />
    );
  }

  if (kind === "multiline" || kind === "json") {
    return (
      <textarea
        id={id}
        rows={kind === "json" ? 4 : 3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={kind === "json" ? '{"amount":"10.00","currency_code":"USD"}' : undefined}
        className={`${inputCls} ${kind === "json" ? "font-mono text-xs" : ""}`}
      />
    );
  }

  if (kind === "color") {
    const validHex = /^#[0-9a-fA-F]{6}$/.test(value) ? value : "#1d4b3c";
    return (
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={`${field.name} color swatch`}
          value={validHex}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-12 cursor-pointer rounded border border-line-strong bg-bg p-0.5"
        />
        <input
          id={id}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="#000000"
          className={`${inputCls} max-w-44 font-mono`}
        />
      </div>
    );
  }

  if (kind === "reference") {
    return (
      <div className="space-y-2">
        <input
          id={id}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="gid://shopify/..."
          className={`${inputCls} font-mono text-xs`}
        />
        {refKind && (
          <ReferencePicker
            kind={refKind}
            label={`Select ${refKind.slice(0, -1)}`}
            excluded={value ? [value] : []}
            onPick={(opt) => onChange(opt.gid)}
          />
        )}
      </div>
    );
  }

  const htmlType =
    kind === "date"
      ? "date"
      : kind === "datetime"
        ? "datetime-local"
        : kind === "url"
          ? "url"
          : kind === "integer" || kind === "decimal"
            ? "number"
            : "text";

  return (
    <input
      id={id}
      type={htmlType}
      step={kind === "decimal" ? "any" : kind === "integer" ? "1" : undefined}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={inputCls}
    />
  );
}

export function MetaobjectEntryForm({
  mode,
  definition,
  entry,
}: {
  mode: "create" | "edit";
  definition: MetaobjectDefinitionView;
  entry?: MetaobjectEntryView;
}) {
  const router = useRouter();
  const initialDrafts = useMemo(
    () => initialFieldDrafts(definition.fieldDefinitions, entry?.fields),
    [definition.fieldDefinitions, entry?.fields],
  );
  const [savedFields, setSavedFields] = useState(initialDrafts);
  const [savedHandle, setSavedHandle] = useState(entry?.handle ?? "");
  const [savedStatus, setSavedStatus] = useState<"active" | "draft">(entry?.status ?? "active");
  const [version, setVersion] = useState(entry?.version ?? 1);

  const [fields, setFields] = useState<Record<string, string>>(initialDrafts);
  const [handle, setHandle] = useState(entry?.handle ?? "");
  const [status, setStatus] = useState<"active" | "draft">(entry?.status ?? "active");
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const dirty =
    handle !== savedHandle ||
    status !== savedStatus ||
    definition.fieldDefinitions.some((fd) => (fields[fd.key] ?? "") !== (savedFields[fd.key] ?? ""));

  function handleDiscard() {
    setFields(savedFields);
    setHandle(savedHandle);
    setStatus(savedStatus);
    setFeedback(null);
    setConflict(false);
  }

  async function handleSave() {
    setFeedback(null);
    setConflict(false);
    for (const fd of definition.fieldDefinitions) {
      if (fd.required && !(fields[fd.key] ?? "").trim()) {
        setFeedback({ kind: "error", message: `${fd.name} is required.` });
        return;
      }
    }
    const payloadFields = buildMetaobjectFieldsPayload(definition.fieldDefinitions.filter(fd => !entry || fields[fd.key] !== savedFields[fd.key]), fields);
    setBusy("save");
    try {
      if (mode === "create") {
        const body: Record<string, unknown> = {
          type: definition.type,
          fields: payloadFields,
          status,
          ...(handle.trim() ? { handle: handle.trim() } : {}),
        };
        const res = await callAdminApi<MetaobjectEntryView>("/metaobjects", { method: "POST", body });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
        } else if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Could not create entry." });
        } else {
          router.push(`/content/metaobjects/${res.data.id}`);
          router.refresh();
        }
      } else if (entry) {
        const body: Record<string, unknown> = {
          expectedVersion: version,
          ...(Object.keys(payloadFields).length && { fields: payloadFields }),
          ...(status !== savedStatus && { status }),
          ...(handle.trim() && handle.trim() !== savedHandle ? { handle: handle.trim() } : {}),
        };
        const res = await callAdminApi<MetaobjectEntryView>(`/metaobjects/${encodeURIComponent(entry.id)}`, {
          method: "PATCH",
          body,
        });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
        } else if (res.status === 409) {
          setConflict(true);
        } else if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Could not save entry." });
        } else {
          setVersion(res.data.version);
          setSavedFields({ ...fields });
          setSavedHandle(res.data.handle);
          setHandle(res.data.handle);
          setSavedStatus(res.data.status);
          setStatus(res.data.status);
          setFeedback({ kind: "ok", message: "Entry saved." });
          router.refresh();
        }
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!entry) return;
    setConfirmDelete(false);
    setBusy("delete");
    setFeedback(null);
    try {
      const res = await callAdminApi(`/metaobjects/${encodeURIComponent(entry.id)}?expectedVersion=${version}`, {
        method: "DELETE",
      });
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (res.status === 409) {
        setConflict(true);
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Could not delete entry." });
      } else {
        router.push(`/content/metaobjects?view=all&type=${encodeURIComponent(definition.type)}`);
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <EditorPanel title={entry ? `${definition.name} · ${entryDisplayName(entry, definition)}` : `Add ${definition.name} entry`}
      back="/content/metaobjects" busy={busy !== null} dirty={dirty}
      footer={<div className="flex gap-2">
                  {mode === "edit" && (
            <div className="mr-auto flex">
              <button
                type="button"
                disabled={busy !== null}
                data-archway-action="cm.metaobject.delete"
                onClick={() => setConfirmDelete(true)}
                className="text-sm text-danger"
              >
                {busy === "delete" ? "Deleting..." : "Delete entry"}
              </button>
            </div>
          )}
        <Button disabled={!!busy} variant="secondary" onClick={() => requestLeave(() => router.push("/content/metaobjects"))}>Cancel</Button>
        <Button disabled={!dirty || !!busy} onClick={() => void handleSave()}
          data-archway-action={mode === "create" ? "cm.metaobject.create" : "cm.metaobject.update"}>
          {busy === "save" ? "Saving…" : "Save"}
        </Button>
      </div>}
    >
      <GovernedFeedback feedback={feedback} />
      {dirty && <button type="button" disabled={!!busy} onClick={handleDiscard} className="text-sm text-muted underline">Discard changes</button>}
      {conflict && (
        <div role="alert" className="banner banner-err flex items-center justify-between gap-3">
          <p className="font-medium">This entry changed since you opened it.</p>
          <button type="button" onClick={() => requestLeave(() => window.location.reload())} className={BUTTON_SECONDARY}>
            Reload
          </button>
        </div>
      )}

      <div className="space-y-4">
        <section>
          {definition.description && <p className="mb-2 text-sm text-muted">{definition.description}</p>}
          {definition.fieldDefinitions.length === 0 ? (
            <p className="text-sm text-muted">This definition has no fields yet.</p>
          ) : (
            <div className="space-y-4">
              {definition.fieldDefinitions.map((fd) => (
                <div key={fd.key} className="space-y-1">
                  <label htmlFor={`mo-field-${fd.key}`} className="flex items-center gap-1.5 text-xs font-medium text-fg">
                    <span>{fd.name}</span>
                    {fd.required && <span className="text-danger">*</span>}
                    <span className="sr-only">
                      {isListFieldType(fd.type) ? `list (${fd.key})` : fd.key}
                    </span>
                  </label>
                  <FieldControl
                    field={fd}
                    value={fields[fd.key] ?? ""}
                    onChange={(next) => setFields((prev) => ({ ...prev, [fd.key]: next }))}
                  />
                  {fd.description && <p className="text-xs text-muted">{fd.description}</p>}
                </div>
              ))}
            </div>
          )}
        </section>

        <div className="space-y-4">
          <section>
            <h3 className="mb-2 text-sm font-medium">Status</h3>
            <SimpleSelect
              ariaLabel="Entry status"
              value={status}
              onValueChange={(v) => setStatus(v as "active" | "draft")}
              options={[
                { value: "active", label: "Active" },
                { value: "draft", label: "Draft" },
              ]}
            />
            <p className="mt-2 text-xs text-muted">
              {definition.storefrontAccess
                ? "Active entries are readable on the storefront."
                : "This definition is admin-only and hidden from the storefront."}
            </p>
          </section>

          <section>
            <label htmlFor="mo-handle" className="mb-1 block text-xs font-medium text-fg">
              Web address
            </label>
            <input
              id="mo-handle"
              type="text"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="auto-generated if blank"
              className={inputCls}
            />
          </section>

        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete metaobject entry?"
        description="This permanently removes the entry."
        confirmLabel="Delete entry"
        danger
        busy={busy === "delete"}
        onConfirm={() => void handleDelete()}
      />
    </EditorPanel>
  );
}
