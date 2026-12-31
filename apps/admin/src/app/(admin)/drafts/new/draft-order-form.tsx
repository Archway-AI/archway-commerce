"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { LeaveGuard } from "../../../../components/save-bar.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import { Combobox } from "../../../../components/ui/combobox.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { MoneyInput, Textarea } from "../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { buildDraftInput, emptyAddress, type AddressForm } from "../../../../lib/draft-input.ts";
import { formatMoney } from "../../../../lib/format.ts";

export type VariantOption = { id: string; label: string; priceMinor: number };
export type CustomerOption = { id: string; email: string; name: string };
type Line = { key: number; kind: "variant" | "custom"; variantId: string; title: string; price: string; quantity: string };

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm font-normal text-fg";

const COUNTRIES = ["CA", "US", "GB", "AU", "NZ", "IE", "FR", "DE", "ES", "IT", "NL", "BE", "CH", "SE", "NO", "DK", "FI", "PT", "AT", "MX", "JP", "SG", "HK", "IN", "BR", "ZA"];
const countryNames = new Intl.DisplayNames("en", { type: "region" });
const COUNTRY_OPTIONS = COUNTRIES.map((c) => ({ value: c, label: countryNames.of(c) ?? c }));

/** Collect the recipient's name, company and shipping address. */
function AddressFields({ label, value, onChange }: { label: string; value: AddressForm; onChange: (next: AddressForm) => void }) {
  const set = (patch: Partial<AddressForm>) => onChange({ ...value, ...patch });
  const input = (key: keyof AddressForm, text: string, extra: { className?: string; autoComplete?: string } = {}) => (
    <label className={`text-[13px] font-medium text-fg ${extra.className ?? ""}`}>{text}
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
      <div className="grid gap-3 sm:col-span-2 sm:grid-cols-3">
      {input("city", "City")}
      {input("zip", "Postal code")}
      <label className="text-[13px] font-medium text-fg">Country
        <SimpleSelect ariaLabel={`${label} country`} className="mt-1 w-full text-sm! font-normal!" value={value.countryCode} onValueChange={(countryCode) => set({ countryCode })} options={COUNTRY_OPTIONS} />
      </label>
      </div>
      {input("provinceCode", "State/province code")}
      {input("phone", "Phone")}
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

  const [uncertain, setUncertain] = useState(false);
  const [confirmRetry, setConfirmRetry] = useState(false);
  const warning = "The connection was lost. A draft may already have been created. Check Orders → Drafts before creating another.";

  async function createDraft() {
    setConfirmRetry(false);
    if (busy) return;
    setFeedback(null);
    const built = buildDraftInput({ lines, customerId, email, note, shippingTitle, shippingPrice, shippingAddress, billingSame, billingAddress }, currency);
    if (!built.ok) return setFeedback({ kind: "error", message: built.error });
    // Shopify's DraftOrderInput.taxExempt. The tax is calculated from the shipping address; an exempt draft ignores any tax typed.
    const body = { ...built.body, ...(taxExempt ? { taxExempt: true } : {}) };
    setBusy(true);
    try {
      const res = await callAdminApi("/draft-orders", { method: "POST", body, idempotencyKey: `ui-draft-${crypto.randomUUID()}` });
      if (res.status >= 500 || res.status === 408 || (res.ok && !res.data)) setUncertain(true);
      else if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not create the draft order." });
      else {
        const id = (res.data as { draftOrder?: { id?: string } } | null)?.draftOrder?.id;
        router.push(id ? `/drafts/${id}` : "/drafts");
      }
    } catch {
      setUncertain(true);
    } finally {
      setBusy(false);
    }
  }

  const snapshot = JSON.stringify({ lines, customerId, email, note, shippingAddress, billingSame, billingAddress, shippingTitle, shippingPrice, taxExempt });
  const [initial] = useState(snapshot);
  const dirty = initial !== snapshot;
  return (
    <form id="new-draft" onSubmit={(e: FormEvent) => {
      e.preventDefault();
      if (uncertain) setConfirmRetry(true);
      else void createDraft();
    }} className="space-y-4">
      {uncertain && <p role="alert" className="banner banner-err">{warning} <Link className="underline" href="/drafts">View drafts</Link></p>}
      <ConfirmDialog open={confirmRetry} onOpenChange={setConfirmRetry} title="Create another draft?"
        description={warning} confirmLabel="Create another draft" onConfirm={() => void createDraft()} busy={busy} />
      <GovernedFeedback feedback={feedback} />
      <LeaveGuard dirty={dirty} />
      <TitleSlot>
        <Link className={BUTTON_SECONDARY} href="/drafts">Cancel</Link>
        <button type="submit" form="new-draft" disabled={busy} data-archway-action="cm.draft_order.create" className={BUTTON_PRIMARY}>{busy ? "Creating…" : "Create draft order"}</button>
      </TitleSlot>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          <Card title="Products">
            <ul className="space-y-3">
              {lines.map((l, i) => (
                <li key={l.key} className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_7rem_6rem_auto] [&>*]:min-w-0" data-testid="draft-line">
                  <div className={l.kind === "variant" ? "space-y-1 sm:col-span-2" : "space-y-1"}>
                    <span className="block text-[13px] font-medium text-fg">{l.kind === "variant" ? "Product" : "Custom item"}</span>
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
                  </div>
                  {l.kind === "custom" ? (
                    <label className="text-[13px] font-medium text-fg">Price<MoneyInput currency={currency} aria-label={`Price for line ${i + 1}`} className={FIELD} inputMode="decimal" placeholder="Price" value={l.price} onChange={(e) => setLine(l.key, { price: e.target.value })} /></label>
                  ) : null}
                  <label className="text-[13px] font-medium text-fg">Quantity<input aria-label={`Quantity for line ${i + 1}`} className={FIELD} inputMode="numeric" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} /></label>
                  {lines.length > 1 ? <button type="button" className={BUTTON_SECONDARY} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove</button> : <span />}
                </li>
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className={BUTTON_SECONDARY} onClick={() => setLines((ls) => [...ls, { key: nextKey(), kind: "variant", variantId: options[0]?.id ?? "", title: "", price: "", quantity: "1" }])}>Add product</button>
              <button type="button" className={BUTTON_SECONDARY} onClick={() => setLines((ls) => [...ls, { key: nextKey(), kind: "custom", variantId: "", title: "", price: "", quantity: "1" }])}>Add custom item</button>
            </div>
          </Card>
          <Card title="Shipping address">
            <AddressFields label="Shipping" value={shippingAddress} onChange={setShippingAddress} />
            <label className="my-3 flex items-center gap-2 text-sm text-fg"><SharedCheckbox checked={billingSame} onCheckedChange={selectedValue => setBillingSame(selectedValue === true)} /> Billing address is the same</label>
            {!billingSame && <AddressFields label="Billing" value={billingAddress} onChange={setBillingAddress} />}
          </Card>
          <Card title="Shipping">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-[13px] font-medium text-fg">Shipping name
                <input aria-label="Shipping name" className={`${FIELD} mt-1`} value={shippingTitle} onChange={(e) => setShippingTitle(e.target.value)} />
              </label>
              <label className="text-[13px] font-medium text-fg">Shipping price ({currency})
                <MoneyInput currency={currency} aria-label="Shipping price" className={`${FIELD} mt-1`} inputMode="decimal" value={shippingPrice} onChange={(e) => setShippingPrice(e.target.value)} />
              </label>
            </div>
          </Card>
        </div>
        <div className="min-w-0 space-y-4">
          <Card title="Customer">
            <div className="space-y-3">
              <span className="block text-[13px] font-medium text-fg">Customer</span>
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
              <label className="block text-[13px] font-medium text-fg">Customer email
                <input aria-label="Customer email" type="email" className={`${FIELD} mt-1`} value={email} onChange={(e) => { setEmail(e.target.value); setCustomerId(""); }} />
              </label>
              <p className="text-xs text-muted">The order is made for this email. A new email creates the customer with the order. Creating a draft does not collect payment.</p>
            </div>
          </Card>
          <Card title="Tax">
            <label className="flex items-center gap-2 text-sm text-fg"><SharedCheckbox checked={taxExempt} onCheckedChange={selectedValue => setTaxExempt(selectedValue === true)} /> This order is tax exempt</label>
            <p className="mt-3 text-xs text-muted">If the shop collects tax, it is worked out from the items, shipping and address. Enter the address to see the estimate.</p>
          </Card>
          <Card title="Notes">
            <label className="block text-[13px] font-medium text-fg">Note
              <Textarea aria-label="Note" rows={3} className="mt-1 text-sm! font-normal" value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
          </Card>
        </div>
      </div>
    </form>
  );
}
