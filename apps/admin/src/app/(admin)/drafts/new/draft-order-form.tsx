"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import { Combobox } from "../../../../components/ui/combobox.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { buildDraftInput, buildDraftPatchInput, emptyAddress, type AddressForm, type DraftForm } from "../../../../lib/draft-input.ts";
import { formatMoney, inputToMinor } from "../../../../lib/format.ts";

export type VariantOption = { id: string; label: string; priceMinor: number };
export type CustomerOption = { id: string; email: string; name: string };
type Line = { key: number; kind: "variant" | "custom"; variantId: string; title: string; price: string; quantity: string };

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg";

const COUNTRIES = ["US", "CA", "GB", "AU", "NZ", "IE", "FR", "DE", "ES", "IT", "NL", "BE", "CH", "SE", "NO", "DK", "FI", "PT", "AT", "MX", "JP", "SG", "HK", "IN", "BR", "ZA"];
const countryNames = new Intl.DisplayNames("en", { type: "region" });

function countryOptionsIncluding(...extraCodes: (string | undefined)[]) {
  const codes = [...COUNTRIES];
  for (const raw of extraCodes) {
    const code = raw?.trim().toUpperCase();
    if (code && /^[A-Z]{2}$/.test(code) && !codes.includes(code)) {
      codes.unshift(code);
    }
  }
  return codes.map((c) => ({ value: c, label: countryNames.of(c) ?? c }));
}

/** Collect the recipient's name, company and shipping address. */
function AddressFields({
  label,
  value,
  countryOptions,
  onChange,
}: {
  label: string;
  value: AddressForm;
  countryOptions: readonly { value: string; label: string }[];
  onChange: (next: AddressForm) => void;
}) {
  const set = (patch: Partial<AddressForm>) => onChange({ ...value, ...patch });
  const input = (key: keyof AddressForm, text: string, extra: { className?: string; autoComplete?: string } = {}) => (
    <label className={`text-xs font-medium text-muted ${extra.className ?? ""}`}>{text}
      <input aria-label={`${label} ${text.toLowerCase()}`} className={`${FIELD} mt-1`} autoComplete={extra.autoComplete} value={value[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </label>
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {input("firstName", "First name")}
      {input("lastName", "Last name")}
      {input("company", "Company", { className: "sm:col-span-2" })}
      {input("address1", "Address", { className: "sm:col-span-2" })}
      {input("address2", "Apartment, suite, etc.", { className: "sm:col-span-2" })}
      {input("city", "City")}
      <label className="text-xs font-medium text-muted">Country/region
        <SimpleSelect ariaLabel={`${label} country`} className="mt-1 w-full" value={value.countryCode} onValueChange={(countryCode) => set({ countryCode })} options={countryOptions} />
      </label>
      {input("provinceCode", "State/province code")}
      {input("zip", "Postal code")}
      {input("phone", "Phone", { className: "sm:col-span-2" })}
    </div>
  );
}

export type DraftOrderEditConfig = {
  id: string;
  version: number;
  initial: DraftForm;
};

/** Builds a Shopify DraftOrderInput and sends POST /draft-orders (create) or PATCH /draft-orders/:id (edit). */
export function DraftOrderForm({
  options,
  customers,
  currency,
  defaultCountry = "US",
  edit,
  onSaved,
  onCancel,
}: {
  options: VariantOption[];
  customers: CustomerOption[];
  currency: string;
  defaultCountry?: string;
  edit?: DraftOrderEditConfig;
  onSaved?: () => void;
  onCancel?: () => void;
}) {
  const router = useRouter();
  const resolvedCountry = /^[A-Z]{2}$/.test(defaultCountry.trim().toUpperCase()) ? defaultCountry.trim().toUpperCase() : "US";
  const initial = edit?.initial;

  const [customerId, setCustomerId] = useState(initial?.customerId ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [shippingAddress, setShippingAddress] = useState<AddressForm>(() => initial?.shippingAddress ?? emptyAddress(resolvedCountry));
  const [billingSame, setBillingSame] = useState(initial?.billingSame ?? true);
  const [billingAddress, setBillingAddress] = useState<AddressForm>(() => initial?.billingAddress ?? emptyAddress(resolvedCountry));
  const [note, setNote] = useState(initial?.note ?? "");
  const [tags, setTags] = useState(initial?.tags ?? "");
  const [discount, setDiscount] = useState(initial?.discount ?? "");
  const [shippingTitle, setShippingTitle] = useState(initial?.shippingTitle ?? "");
  const [shippingPrice, setShippingPrice] = useState(initial?.shippingPrice ?? "");
  const [taxExempt, setTaxExempt] = useState(Boolean(initial?.taxExempt));
  const [lines, setLines] = useState<Line[]>(() => {
    if (initial && initial.lines.length > 0) {
      return initial.lines.map((l, idx) => ({ ...l, key: idx + 1 }));
    }
    return [{ key: 1, kind: "variant", variantId: options[0]?.id ?? "", title: "", price: "", quantity: "1" }];
  });
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);

  const countryOptions = useMemo(
    () => countryOptionsIncluding(resolvedCountry, shippingAddress.countryCode, billingAddress.countryCode),
    [resolvedCountry, shippingAddress.countryCode, billingAddress.countryCode],
  );

  const allVariantOptions = useMemo(() => {
    const map = new Map(options.map((o) => [o.id, o]));
    for (const l of lines) {
      if (l.kind === "variant" && l.variantId && !map.has(l.variantId)) {
        map.set(l.variantId, {
          id: l.variantId,
          label: l.title || l.variantId,
          priceMinor: l.price ? inputToMinor(l.price, currency) : 0,
        });
      }
    }
    return [...map.values()];
  }, [options, lines, currency]);

  const setLine = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const nextKey = () => Math.max(0, ...lines.map((l) => l.key)) + 1;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const formState: DraftForm = {
      lines,
      customerId,
      email,
      note,
      tags,
      discount,
      shippingTitle,
      shippingPrice,
      shippingAddress,
      billingSame,
      billingAddress,
      taxExempt,
    };
    const built = edit
      ? buildDraftPatchInput(formState, edit.version)
      : buildDraftInput(formState);
    if (!built.ok) return setFeedback({ kind: "error", message: built.error });
    setBusy(true);
    try {
      const res = edit
        ? await callAdminApi(`/draft-orders/${edit.id}`, {
            method: "PATCH",
            body: built.body,
            idempotencyKey: `ui-draft-edit-${edit.id}-${crypto.randomUUID()}`,
          })
        : await callAdminApi("/draft-orders", {
            method: "POST",
            body: built.body,
            idempotencyKey: `ui-draft-${crypto.randomUUID()}`,
          });
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        if (res.status === 409 && res.error?.toLowerCase().includes("version")) {
          setFeedback({ kind: "stale", message: res.error });
        } else {
          setFeedback({ kind: "error", message: res.error ?? (edit ? "Could not update the draft order." : "Could not create the draft order.") });
        }
      } else if (edit) {
        setFeedback({ kind: "ok", message: "Draft order updated." });
        onSaved?.();
        router.refresh();
      } else {
        const id = (res.data as { draftOrder?: { id?: string } } | null)?.draftOrder?.id;
        router.push(id ? `/drafts/${id}` : "/drafts");
      }
    } finally {
      setBusy(false);
    }
  }

  const priceOf = (id: string) => allVariantOptions.find((o) => o.id === id)?.priceMinor;
  return (
    <form onSubmit={submit} className="space-y-5">
      <GovernedFeedback feedback={feedback} />
      <Card title="Products">
        <ul className="space-y-3">
          {lines.map((l, i) => (
            <li key={l.key} className="grid gap-2 sm:grid-cols-[1fr_7rem_6rem_auto]" data-testid="draft-line">
              {l.kind === "variant" ? (
                <Combobox
                  ariaLabel={`Product for line ${i + 1}`}
                  value={l.variantId}
                  onChange={(v) => setLine(l.key, { variantId: v })}
                  options={allVariantOptions.map((o) => ({ value: o.id, label: `${o.label} (${formatMoney(o.priceMinor, currency)})` }))}
                  placeholder={allVariantOptions.length === 0 ? "No products yet" : "Select product..."}
                  searchPlaceholder="Search products..."
                />
              ) : (
                <Input aria-label={`Custom item title for line ${i + 1}`} placeholder="Custom item" value={l.title} onChange={(e) => setLine(l.key, { title: e.target.value })} />
              )}
              {l.kind === "custom" ? (
                <input aria-label={`Price for line ${i + 1}`} className={`${FIELD} tabular-nums`} inputMode="decimal" placeholder="Price" value={l.price} onChange={(e) => setLine(l.key, { price: e.target.value })} />
              ) : (
                <span className="self-center tabular-nums text-xs text-muted">{priceOf(l.variantId) === undefined ? "" : formatMoney(priceOf(l.variantId)!, currency)}</span>
              )}
              <input aria-label={`Quantity for line ${i + 1}`} className={`${FIELD} tabular-nums`} inputMode="numeric" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
              {lines.length > 1 ? <button type="button" className={BUTTON_SECONDARY} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove</button> : <span />}
            </li>
          ))}
        </ul>
        <div className="mt-3 flex gap-2">
          <button type="button" className={BUTTON_SECONDARY} onClick={() => setLines((ls) => [...ls, { key: nextKey(), kind: "variant", variantId: options[0]?.id ?? "", title: "", price: "", quantity: "1" }])}>Add product</button>
          <button type="button" className={BUTTON_SECONDARY} onClick={() => setLines((ls) => [...ls, { key: nextKey(), kind: "custom", variantId: "", title: "", price: "", quantity: "1" }])}>Add custom item</button>
        </div>
      </Card>
      <Card title="Customer">
        <div className="space-y-3">
          <Combobox
            ariaLabel="Customer"
            value={customerId}
            onChange={(v) => {
              setCustomerId(v);
              const c = customers.find((x) => x.id === v);
              setEmail(c?.email ?? "");
            }}
            options={customers.map((c) => ({ value: c.id, label: c.name ? (c.email ? `${c.name} (${c.email})` : c.name) : (c.email || c.id) }))}
            placeholder={customers.length === 0 ? "No customers yet" : "Search or select a customer"}
            searchPlaceholder="Search customers..."
            allowClear
          />
          <label className="block text-xs font-medium text-muted">Customer email
            <input aria-label="Customer email" type="email" className={`${FIELD} mt-1`} value={email} onChange={(e) => { setEmail(e.target.value); setCustomerId(""); }} />
          </label>
          <p className="text-xs text-muted">The order is made for this email. Pick an existing customer, or type a new email and the customer is created with the order.</p>
        </div>
      </Card>
      <Card title="Shipping address">
        <AddressFields label="Shipping" value={shippingAddress} countryOptions={countryOptions} onChange={setShippingAddress} />
      </Card>
      <Card title="Billing address">
        <label className="mb-3 flex items-center gap-2 text-sm text-fg"><input type="checkbox" checked={billingSame} onChange={(e) => setBillingSame(e.target.checked)} /> Same as shipping address</label>
        {!billingSame && <AddressFields label="Billing" value={billingAddress} countryOptions={countryOptions} onChange={setBillingAddress} />}
      </Card>
      <Card title="Notes & tags">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs font-medium text-muted">Note
            <input aria-label="Note" className={`${FIELD} mt-1`} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <label className="block text-xs font-medium text-muted">Tags (comma-separated)
            <input aria-label="Tags" className={`${FIELD} mt-1`} placeholder="wholesale, rush" value={tags} onChange={(e) => setTags(e.target.value)} />
          </label>
        </div>
      </Card>
      <Card title="Shipping & discount">
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-xs font-medium text-muted">Shipping name
            <input aria-label="Shipping name" className={`${FIELD} mt-1`} value={shippingTitle} onChange={(e) => setShippingTitle(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-muted">Shipping price ({currency})
            <input aria-label="Shipping price" className={`${FIELD} mt-1 tabular-nums`} inputMode="decimal" value={shippingPrice} onChange={(e) => setShippingPrice(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-muted">Order discount ({currency})
            <input aria-label="Order discount" className={`${FIELD} mt-1 tabular-nums`} inputMode="decimal" placeholder="0.00" value={discount} onChange={(e) => setDiscount(e.target.value)} />
          </label>
        </div>
      </Card>
      <Card title="Tax">
        <p className="mb-3 text-xs text-muted">If this shop calculates tax, it comes from the items, shipping and the shipping address above. Give the address to see the estimated tax.</p>
        <label className="flex items-center gap-2 text-xs text-fg"><input type="checkbox" checked={taxExempt} onChange={(e) => setTaxExempt(e.target.checked)} /> This order is tax exempt</label>
      </Card>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={busy}
          data-archway-action={edit ? "cm.draft_order.update" : "cm.draft_order.create"}
          className={BUTTON_PRIMARY}
        >
          {busy ? (edit ? "Saving…" : "Creating…") : edit ? "Save draft changes" : "Create draft order"}
        </button>
        {edit && onCancel && (
          <button type="button" disabled={busy} onClick={onCancel} className={BUTTON_SECONDARY}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
