"use client";

// One dialog creates and edits webhooks. Creation sets the event, format and API version.
// Edits keep the event fixed and can change the URL, fields, filter and name.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { Check, ChevronDown, ChevronRight, X } from "lucide-react";
import { INPUT, LABEL } from "../../../../../components/form-styles.ts";
import { NoticeBanner, type Notice } from "../../apps/apps-ui.tsx";
import { webhookAction } from "./actions.ts";
import { EMPTY_FORM, canSubmitWebhookForm, filterTopics, formFor, groupTopics, hasErrors, validateForm } from "./model.ts";
import type { CatalogueTopic, FormErrors, SubscriptionView, WebhookFormValues } from "./model.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { NativeSelect } from "../../../../../components/ui/native-select.tsx";

function Field({ id, label, error, hint, children }: { id: string; label: string; error?: string | undefined; hint?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-xs text-danger">
          {error}
        </p>
      ) : (
        hint && (
          <p id={`${id}-hint`} className="mt-1 text-xs text-muted">
            {hint}
          </p>
        )
      )}
    </div>
  );
}

/**
 * Searchable, keyboard-accessible DOM Event combobox. Avoids OS-level native <select> popups that
 * escape the web accessibility tree and time out in browser drivers, while allowing fast type-to-filter.
 */
function EventCombobox({
  id,
  topics,
  value,
  error,
  describedBy,
  onChange,
  onOpenChange,
  onEscapeClose,
}: {
  id: string;
  topics: readonly CatalogueTopic[];
  value: string;
  error?: string | undefined;
  describedBy?: string | undefined;
  onChange: (topic: string) => void;
  onOpenChange?: (open: boolean) => void;
  onEscapeClose?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpenState] = useState(false);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  const [query, setQuery] = useState(value);
  const [highlighted, setHighlighted] = useState(0);
  const listboxId = `${id}-listbox`;

  const searchTerm = open && query !== value ? query : "";
  const grouped = useMemo(() => groupTopics(filterTopics(topics, searchTerm)), [topics, searchTerm]);
  const flatOptions = useMemo(() => grouped.flatMap((g) => g.topics), [grouped]);

  const activeIndex = flatOptions.length > 0 ? Math.min(highlighted, flatOptions.length - 1) : -1;
  const activeOption = activeIndex >= 0 ? flatOptions[activeIndex] : undefined;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setQuery(value);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open, value, setOpen]);

  const selectTopic = (topic: string) => {
    onChange(topic);
    setQuery(topic);
    setOpen(false);
    setHighlighted(0);
  };

  const clearTopic = () => {
    onChange("");
    setQuery("");
    setHighlighted(0);
    setOpen(true);
    inputRef.current?.focus();
  };

  return (
    <div ref={containerRef} className="relative">
      <div className="relative flex items-center">
        <input
          ref={inputRef}
          id={id}
          type="text"
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={open && activeOption ? `${id}-opt-${activeOption.topic}` : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          placeholder="Select or search an event (e.g. products/update)"
          value={open ? query : value}
          onFocus={() => {
            setOpen(true);
            setQuery(value);
            setHighlighted(0);
          }}
          onChange={(e) => {
            const next = e.target.value;
            setQuery(next);
            setOpen(true);
            setHighlighted(0);
            if (!next.trim()) onChange("");
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (!open) {
                setOpen(true);
                setHighlighted(0);
              } else if (flatOptions.length > 0) {
                setHighlighted((i) => (i + 1) % flatOptions.length);
              }
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (!open) {
                setOpen(true);
                setHighlighted(Math.max(flatOptions.length - 1, 0));
              } else if (flatOptions.length > 0) {
                setHighlighted((i) => (i - 1 + flatOptions.length) % flatOptions.length);
              }
            } else if (e.key === "Enter" && open) {
              e.preventDefault();
              if (activeOption) selectTopic(activeOption.topic);
            } else if (e.key === "Escape" && open) {
              e.preventDefault();
              e.stopPropagation();
              onEscapeClose?.();
              setOpen(false);
              setQuery(value);
            } else if (e.key === "Tab" && open) {
              setOpen(false);
              setQuery(value);
            }
          }}
          className={`${INPUT} pr-14`}
        />
        <div className="absolute right-1.5 flex items-center gap-0.5">
          {value && (
            <button
              type="button"
              aria-label="Clear event"
              onClick={clearTopic}
              className="inline-flex size-7 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg cursor-pointer"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
          <button
            type="button"
            aria-label="Toggle event list"
            tabIndex={-1}
            onClick={() => {
              if (open) {
                setOpen(false);
                setQuery(value);
              } else {
                setOpen(true);
                setQuery(value);
                setHighlighted(0);
                inputRef.current?.focus();
              }
            }}
            className="inline-flex size-7 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg cursor-pointer"
          >
            <ChevronDown className={`size-4 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
          </button>
        </div>
      </div>

      {open && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Webhook events"
          className="absolute left-0 right-0 z-50 mt-1 max-h-60 overflow-y-auto rounded-[var(--radius-md)] border border-line bg-surface p-1 shadow-lg"
        >
          {grouped.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-muted">No matching events.</p>
          ) : (
            grouped.map((group) => (
              <div key={group.area} role="group" aria-label={group.label} className="py-1 first:pt-0">
                <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted">{group.label}</div>
                {group.topics.map((entry) => {
                  const isSelected = entry.topic === value;
                  const isActive = activeOption?.topic === entry.topic;
                  return (
                    <div
                      key={entry.topic}
                      id={`${id}-opt-${entry.topic}`}
                      role="option"
                      aria-selected={isSelected}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectTopic(entry.topic);
                      }}
                      onMouseEnter={() => {
                        const idx = flatOptions.findIndex((t) => t.topic === entry.topic);
                        if (idx >= 0) setHighlighted(idx);
                      }}
                      className={`flex cursor-pointer items-start justify-between gap-2 rounded px-2.5 py-1.5 text-sm ${
                        isActive ? "bg-surface-strong text-fg" : "text-fg hover:bg-hover"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 font-medium">
                          <span>{entry.topic}</span>
                          {entry.status === "reserved" && <span className="text-xs font-normal text-muted">(not sent yet)</span>}
                        </div>
                        <p className="truncate text-xs text-muted">{entry.description}</p>
                      </div>
                      {isSelected && <Check className="mt-0.5 size-4 shrink-0 text-fg" aria-hidden />}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

type Props = {
  mode: "create" | "edit";
  topics: readonly CatalogueTopic[];
  apiVersion: string;
  /** The subscription being edited. */
  subscription?: SubscriptionView | undefined;
  /** The number that names the subscription in engine paths. */
  number?: string | undefined;
  onClose: () => void;
  /** The write went through (`ok`) or is waiting for an owner (`pending`). */
  onDone: (notice: Notice) => void;
};

export function WebhookFormDialog({ mode, topics, apiVersion, subscription, number, onClose, onDone }: Props) {
  const uid = useId();
  const initial = mode === "edit" && subscription ? formFor(subscription, topics) : EMPTY_FORM;
  const [values, setValues] = useState<WebhookFormValues>(initial);
  const [errors, setErrors] = useState<FormErrors>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(mode === "edit" && Boolean(initial.name || initial.includeFields || initial.filter));
  const eventListOpenRef = useRef(false);
  const skipDialogEscapeRef = useRef(false);
  const handleEventListOpenChange = useCallback((isOpen: boolean) => {
    eventListOpenRef.current = isOpen;
  }, []);
  // One key per opening of the dialog, so pressing Create twice cannot make two webhooks. (randomUUID is missing on an http page that is not local.)
  const [idempotencyKey] = useState(() => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const id = (name: string) => `${uid}-${name}`;
  const set = <K extends keyof WebhookFormValues>(key: K, value: WebhookFormValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined }));
  };

  const selected = topics.find((entry) => entry.topic === values.topic);
  const canSubmit = canSubmitWebhookForm(values, mode);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const found = validateForm(values, mode);
    setErrors(found);
    if (hasErrors(found)) {
      if (found.name || found.includeFields) setMore(true);
      return;
    }
    setBusy(true);
    setNotice(null);
    const res =
      mode === "create"
        ? await webhookAction({ kind: "create", values, idempotencyKey })
        : await webhookAction({ kind: "update", id: number ?? "", values });
    setBusy(false);
    if (!res.ok) {
      if (res.notice.kind === "pending") return onDone({ kind: "pending" });
      return setNotice(res.notice.kind === "conflict" ? { kind: "conflict" } : res.notice);
    }
    onDone({ kind: "ok", message: mode === "create" ? "Webhook created." : "Webhook saved." });
  }

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !busy && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content
          onEscapeKeyDown={(event) => {
            if (eventListOpenRef.current || skipDialogEscapeRef.current) {
              skipDialogEscapeRef.current = false;
              event.preventDefault();
            }
          }}
          className="fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[var(--radius-lg)] border border-line bg-surface p-5 shadow-xl"
        >
          <Dialog.Title className="text-base font-semibold text-fg">{mode === "create" ? "Create webhook" : "Edit webhook"}</Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-muted">
            {mode === "create" ? "We send a message to your URL each time the event happens in your store." : "Change where and how this webhook is sent. The event cannot change."}
          </Dialog.Description>

          <form onSubmit={submit} noValidate className="mt-4 space-y-4">
            <NoticeBanner notice={notice} />

            {mode === "create" ? (
              <Field id={id("topic")} label="Event" error={errors.topic} hint={selected?.description}>
                <EventCombobox
                  id={id("topic")}
                  topics={topics}
                  value={values.topic}
                  error={errors.topic}
                  describedBy={errors.topic ? `${id("topic")}-error` : selected?.description ? `${id("topic")}-hint` : undefined}
                  onChange={(topic) => set("topic", topic)}
                  onOpenChange={handleEventListOpenChange}
                  onEscapeClose={() => { skipDialogEscapeRef.current = true; }}
                />
              </Field>
            ) : (
              <Field id={id("topic")} label="Event">
                <input id={id("topic")} className={`${INPUT} bg-hover`} value={values.topic} readOnly />
              </Field>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field id={id("format")} label="Format" hint="Only JSON is supported. XML is not supported.">
                <NativeSelect id={id("format")} className={INPUT} value="JSON" onChange={() => undefined} aria-describedby={`${id("format")}-hint`}>
                  <option value="JSON">JSON</option>
                </NativeSelect>
              </Field>
              <Field id={id("version")} label="Webhook API version" hint="Set by the store. It cannot be changed here.">
                <NativeSelect id={id("version")} className={`${INPUT} bg-hover`} value={apiVersion} disabled aria-describedby={`${id("version")}-hint`}>
                  <option value={apiVersion}>{apiVersion}</option>
                </NativeSelect>
              </Field>
            </div>

            <Field id={id("url")} label="URL" error={errors.callbackUrl} hint="The address that receives the notifications. It must start with https://">
              <input
                id={id("url")}
                className={INPUT}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={values.callbackUrl}
                onChange={(e) => set("callbackUrl", e.target.value)}
                placeholder="https://example.com/webhooks"
                aria-invalid={errors.callbackUrl ? true : undefined}
                aria-describedby={errors.callbackUrl ? `${id("url")}-error` : `${id("url")}-hint`}
              />
            </Field>

            <div>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-sm font-medium text-fg hover:underline"
                aria-expanded={more}
                aria-controls={id("more")}
                onClick={() => setMore((open) => !open)}
              >
                {more ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
                More options
              </button>
              {more && (
                <div id={id("more")} className="mt-3 space-y-4">
                  <Field id={id("name")} label="Name (optional)" error={errors.name} hint="Shown in the list and sent with each notification.">
                    <input id={id("name")} className={INPUT} value={values.name} onChange={(e) => set("name", e.target.value)} maxLength={150} aria-invalid={errors.name ? true : undefined} />
                  </Field>
                  <Field id={id("fields")} label="Fields to include (optional)" error={errors.includeFields} hint="Separate field names with commas. Leave empty to send every field.">
                    <input
                      id={id("fields")}
                      className={INPUT}
                      value={values.includeFields}
                      onChange={(e) => set("includeFields", e.target.value)}
                      placeholder="id, title, updated_at"
                      aria-invalid={errors.includeFields ? true : undefined}
                    />
                  </Field>
                  <Field id={id("filter")} label="Filter (optional)" error={errors.filter} hint="Only send notifications that match. For example: status:active">
                    <input id={id("filter")} className={INPUT} value={values.filter} onChange={(e) => set("filter", e.target.value)} spellCheck={false} />
                  </Field>
                </div>
              )}
            </div>

            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button type="button" className={BUTTON_SECONDARY} onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className={BUTTON_PRIMARY} disabled={busy || !canSubmit}>
                {busy ? "Saving…" : mode === "create" ? "Create webhook" : "Save"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
