"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import { Combobox } from "../../../../components/ui/combobox.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { buildDraftInput, emptyAddress, type AddressForm } from "../../../../lib/draft-input.ts";
import { formatMoney } from "../../../../lib/format.ts";

export type VariantOption = { id: string; label: string; priceMinor: number };
export type CustomerOption = { id: string; email: string; name: string };
type Line = { key: number; kind: "variant" | "custom"; variantId: string; title: string; price: string; quantity: string };

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg";

const COUNTRIES = ["CA", "US", "GB", "AU", "NZ", "IE", "FR", "DE", "ES", "IT", "NL", "BE", "CH", "SE", "NO", "DK", "FI", "PT", "AT", "MX", "JP", "SG", "HK", "IN", "BR", "ZA"];
const countryNames = new Intl.DisplayNames("en", { type: "region" });
const COUNTRY_OPTIONS = COUNTRIES.map((c) => ({ value: c, label: countryNames.of(c) ?? c }));

/** Collect the recipient's name, company and shipping address. */
function AddressFields({ label, value, onChange }: { label: string; value: AddressForm; onChange: (next: AddressForm) => void }) {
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
        <SimpleSelect ariaLabel={`${label} country`} className="mt-1 w-full" value={value.countryCode} onValueChange={(countryCode) => set({ countryCode })} options={COUNTRY_OPTIONS} />
      </label>
      {input("provinceCode", "State/province code")}
      {input("zip", "Postal code")}
      {input("phone", "Phone", { className: "sm:col-span-2" })}
    </div>
  );
}

/** Builds a Shopify DraftOrderInput (lineItems, email, note, shippingLine) and posts it to POST /draft-orders. */
export function DraftOrderForm({ options, customers, currency }: { options: VariantOption[]; customers: CustomerOption[]; currency: string }) {
  const router = useRouter();
  const [customerId, setCustomerId] = useState("");
  const [email, setEmail] = useState("");
  const [shippingAddress, setShippingAddress] = useState<AddressForm>(emptyAddress("CA"));
  const [billingSame, setBillingSame] = useState(true);
  const [billingAddress, setBillingAddress] = useState<AddressForm>(emptyAddress("CA"));
  const [note, setNote] = useState("");
  const [shippingTitle, setShippingTitle] = useState("");
  const [shippingPrice, setShippingPrice] = useState("");
  const [taxExempt, setTaxExempt] = useState(false);
  const [lines, setLines] = useState<Line[]>([{ key: 1, kind: "variant", variantId: options[0]?.id ?? "", title: "", price: "", quantity: "1" }]);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);
  const setLine = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const nextKey = () => Math.max(0, ...lines.map((l) => l.key)) + 1;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const built = buildDraftInput({ lines, customerId, email, note, shippingTitle, shippingPrice, shippingAddress, billingSame, billingAddress });
    if (!built.ok) return setFeedback({ kind: "error", message: built.error });
    // Shopify's DraftOrderInput.taxExempt. The tax is calculated from the shipping address; an exempt draft ignores any tax typed.
    const body = { ...built.body, ...(taxExempt ? { taxExempt: true } : {}) };
    setBusy(true);
    try {
      const res = await callAdminApi("/draft-orders", { method: "POST", body, idempotencyKey: `ui-draft-${crypto.randomUUID()}` });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not create the draft order." });
      else {
        const id = (res.data as { draftOrder?: { id?: string } } | null)?.draftOrder?.id;
        router.push(id ? `/drafts/${id}` : "/drafts");
      }
    } finally {
      setBusy(false);
    }
  }

  const priceOf = (id: string) => options.find((o) => o.id === id)?.priceMinor;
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
                  options={options.map((o) => ({ value: o.id, label: `${o.label} (${formatMoney(o.priceMinor, currency)})` }))}
                  placeholder={options.length === 0 ? "No products yet" : "Select product..."}
                  searchPlaceholder="Search products..."
                />
              ) : (
                <Input aria-label={`Custom item title for line ${i + 1}`} placeholder="Custom item" value={l.title} onChange={(e) => setLine(l.key, { title: e.target.value })} />
              )}
              {l.kind === "custom" ? (
                <input aria-label={`Price for line ${i + 1}`} className={FIELD} inputMode="decimal" placeholder="Price" value={l.price} onChange={(e) => setLine(l.key, { price: e.target.value })} />
              ) : (
                <span className="self-center text-xs text-muted">{priceOf(l.variantId) === undefined ? "" : formatMoney(priceOf(l.variantId)!, currency)}</span>
              )}
              <input aria-label={`Quantity for line ${i + 1}`} className={FIELD} inputMode="numeric" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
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
            options={customers.map((c) => ({ value: c.id, label: c.name ? `${c.name} (${c.email})` : c.email }))}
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
        <AddressFields label="Shipping" value={shippingAddress} onChange={setShippingAddress} />
      </Card>
      <Card title="Billing address">
        <label className="mb-3 flex items-center gap-2 text-sm text-fg"><input type="checkbox" checked={billingSame} onChange={(e) => setBillingSame(e.target.checked)} /> Same as shipping address</label>
        {!billingSame && <AddressFields label="Billing" value={billingAddress} onChange={setBillingAddress} />}
      </Card>
      <Card title="Notes">
        <label className="block text-xs font-medium text-muted">Note
          <input aria-label="Note" className={`${FIELD} mt-1`} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </Card>
      <Card title="Shipping">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-medium text-muted">Shipping name
            <input aria-label="Shipping name" className={`${FIELD} mt-1`} value={shippingTitle} onChange={(e) => setShippingTitle(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-muted">Shipping price ({currency})
            <input aria-label="Shipping price" className={`${FIELD} mt-1`} inputMode="decimal" value={shippingPrice} onChange={(e) => setShippingPrice(e.target.value)} />
          </label>
        </div>
      </Card>
      <Card title="Tax">
        <p className="mb-3 text-xs text-muted">If this shop calculates tax, it comes from the items, shipping and the shipping address above. Give the address to see the estimated tax.</p>
        <label className="flex items-center gap-2 text-xs text-fg"><input type="checkbox" checked={taxExempt} onChange={(e) => setTaxExempt(e.target.checked)} /> This order is tax exempt</label>
      </Card>
      <button type="submit" disabled={busy} data-archway-action="cm.draft_order.create" className={BUTTON_PRIMARY}>{busy ? "Creating…" : "Create draft order"}</button>
    </form>
  );
}
