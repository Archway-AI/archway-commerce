"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Check as CheckIcon, Copy, CopyPlus, Share2 } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { ResourcePicker } from "../../../components/resource-picker.tsx";
import { SaveBar } from "../../../components/save-bar.tsx";
import { Card } from "../../../components/ui.tsx";
import {
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { Input } from "../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import {
  blankDiscount,
  buildDiscountPayload,
  discountShareUrl,
  discountStateFrom,
  duplicateDiscountState,
  type DiscountFormState,
} from "../../../lib/discount-form.ts";
import type { DiscountView } from "../../../lib/engine-types.ts";
import type { DiscountType } from "./discount-info.ts";

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-[13px] text-fg disabled:opacity-60";

function Radio<T extends string>({ name, value, current, onPick, children }: { name: string; value: T; current: T; onPick: (v: T) => void; children: ReactNode }) {
  return (
    <label className="flex items-center gap-2 text-[13px] text-fg">
      <input type="radio" name={name} checked={current === value} onChange={() => onPick(value)} className="size-4" />
      {children}
    </label>
  );
}

function Check({ checked, onChange, children, note }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; note?: string }) {
  return (
    <label className="flex items-start gap-2 text-[13px] text-fg">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4 rounded border-line-strong" />
      <span>{children}{note && <span className="block text-xs text-muted">{note}</span>}</span>
    </label>
  );
}

const SECTION = "space-y-3 border-t border-line pt-4 first:border-t-0 first:pt-0";
const H = ({ children }: { children: ReactNode }) => <h3 className="text-[13px] font-semibold text-fg">{children}</h3>;

const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("");

/** Build the summary card's list of discount details. */
function details(s: DiscountFormState): string[] {
  const out: string[] = [];
  out.push(s.eligibility === "customers" ? `${s.customers.length || "Specific"} customer${s.customers.length === 1 ? "" : "s"}` : "All customers");
  if (s.type === "shipping") out.push(s.countryMode === "selected" && s.countryCodes.trim() ? `For ${s.countryCodes.toUpperCase()}` : "For all countries");
  if (s.type !== "bxgy") out.push(s.minimum === "amount" && s.minAmount ? `Minimum purchase of ${s.minAmount}` : s.minimum === "quantity" && s.minQuantity ? `Minimum purchase of ${s.minQuantity} items` : "No minimum purchase requirement");
  out.push(s.limitTotal && s.usageLimit ? `Limit of ${s.usageLimit} uses` : "No usage limits");
  if (s.oncePerCustomer) out.push("One use per customer");
  const combos = (["product", "order", "shipping"] as const).filter((k) => s.combines[k]);
  out.push(combos.length ? `Combines with ${combos.join(", ")} discounts` : "Can't combine with other discounts");
  out.push(s.hasEnd && s.endsAt ? `Active from ${s.startsAt.replace("T", " ")} to ${s.endsAt.replace("T", " ")}` : `Active from ${s.startsAt.replace("T", " ")}`);
  return out;
}

export function DiscountForm({
  mode,
  type,
  discount,
  duplicateFrom,
  storefrontDomain,
  currency,
}: {
  mode: "create" | "edit";
  /** Which of the four discount types this page makes or edits. */
  type: DiscountType;
  discount?: DiscountView | undefined;
  duplicateFrom?: DiscountView | undefined;
  storefrontDomain?: string | null | undefined;
  currency: string;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement | null>(null);
  const makeInitial = (): DiscountFormState =>
    discount ? discountStateFrom(discount, currency) : duplicateFrom ? duplicateDiscountState(duplicateFrom, currency) : blankDiscount(type);
  const [savedState, setSavedState] = useState<DiscountFormState>(makeInitial);
  const [savedActive, setSavedActive] = useState(discount?.active ?? true);
  const [s, setS] = useState<DiscountFormState>(savedState);
  const set = (patch: Partial<DiscountFormState>) => setS((p) => ({ ...p, ...patch }));
  const [active, setActive] = useState(discount?.active ?? true);
  const [version, setVersion] = useState(discount?.version ?? 1);
  const [syncedVersion, setSyncedVersion] = useState(discount?.version);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [redirectPath, setRedirectPath] = useState("");
  const [copiedShare, setCopiedShare] = useState(false);

  if (discount && discount.version !== syncedVersion) {
    setSyncedVersion(discount.version);
    if (discount.version > version) {
      const fresh = discountStateFrom(discount, currency);
      setVersion(discount.version);
      setSavedState(fresh);
      setSavedActive(discount.active);
      setS(fresh);
      setActive(discount.active);
      setConflict(false);
      setFeedback(null);
    }
  }

  const dirty = Boolean(duplicateFrom) || active !== savedActive || JSON.stringify(s) !== JSON.stringify(savedState);
  const shareUrl = discountShareUrl(storefrontDomain, s.code || discount?.code, redirectPath);

  function handleDiscard() {
    setS(savedState);
    setActive(savedActive);
    setFeedback(null);
    setConflict(false);
  }

  const isConflict = (res: { status: number; error: string | null }) => res.status === 409 || /version|changed since/i.test(res.error ?? "");
  const scopeOptions = [{ value: "products", label: "Specific products" }, { value: "collections", label: "Specific collections" }];
  const typeName = { product: "Amount off products", order: "Amount off order", bxgy: "Buy X get Y", shipping: "Free shipping" }[s.type];

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setConflict(false);
    if (s.type === "product" && s.items.length === 0) { setFeedback({ kind: "error", message: `Choose the ${s.appliesTo} this discount applies to.` }); return; }
    if (s.type === "bxgy" && (s.buyItems.length === 0 || s.getItems.length === 0)) { setFeedback({ kind: "error", message: "Choose what the customer buys and what they get." }); return; }
    if (s.eligibility === "customers" && s.customers.length === 0) { setFeedback({ kind: "error", message: "Choose the customers who can use this discount." }); return; }
    const payload = { ...buildDiscountPayload(s, currency, mode), active };

    setBusy("save");
    try {
      if (mode === "create") {
        const res = await callAdminApi<DiscountView>("/discounts", { method: "POST", body: payload });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
        } else if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Failed to create discount." });
        } else {
          router.push(`/discounts/${res.data.id}`);
          router.refresh();
        }
      } else if (discount) {
        const res = await callAdminApi<DiscountView>(`/discounts/${discount.id}`, { method: "PATCH", body: { ...payload, expectedVersion: version } });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
        } else if (isConflict(res)) {
          setConflict(true);
        } else if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Failed to update discount." });
        } else {
          setVersion(res.data.version);
          setSavedState(s);
          setSavedActive(active);
          setFeedback({ kind: "ok", message: "Discount saved." });
          router.refresh();
        }
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm the save. Check your connection and reload discounts before trying again." });
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!discount) return;
    setFeedback(null);
    setConflict(false);
    setBusy("delete");
    try {
      const res = await callAdminApi(`/discounts/${discount.id}?expectedVersion=${version}`, {
        method: "DELETE",
      });
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (isConflict(res)) {
        setConflict(true);
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Failed to delete discount." });
      } else {
        router.push("/discounts");
        router.refresh();
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm deletion. Check your connection and reload discounts before trying again." });
    } finally {
      setConfirmDelete(false);
      setBusy(null);
    }
  }

  const isCode = s.method === "code";
  return (
    <div className="space-y-4">
      <SaveBar
        dirty={dirty}
        saving={busy === "save"}
        onSave={() => formRef.current?.requestSubmit()}
        onDiscard={handleDiscard}
        note="Unsaved discount"
        action="cm.discount.save"
      />
      <form ref={formRef} onSubmit={handleSubmit} className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete discount?"
        description="This permanently removes the discount. Customers will no longer be able to use it."
        confirmLabel="Delete discount"
        danger
        busy={busy === "delete"}
        onConfirm={() => void handleDelete()}
      />
      <Dialog open={promoteOpen} onOpenChange={setPromoteOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Promote discount</DialogTitle>
            <DialogDescription>Share a link that applies this discount automatically when shoppers visit your store.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 px-4 py-4 text-[13px]">
            {isCode ? (
              shareUrl ? (
                <>
                  <label className="block text-xs font-medium text-fg">
                    Optional landing path
                    <input
                      type="text"
                      value={redirectPath}
                      onChange={(e) => setRedirectPath(e.target.value)}
                      placeholder="/collections/all"
                      className={`${inputCls} mt-1 font-mono`}
                    />
                  </label>
                  <div>
                    <p className="mb-1 text-xs font-medium text-fg">Shareable link</p>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        readOnly
                        aria-label="Shareable discount link"
                        value={shareUrl}
                        className={`${inputCls} font-mono text-xs`}
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                          void navigator.clipboard?.writeText(shareUrl).catch(() => {});
                          setCopiedShare(true);
                          setTimeout(() => setCopiedShare(false), 1800);
                        }}
                      >
                        {copiedShare ? <CheckIcon className="mr-1 size-3.5" aria-hidden /> : <Copy className="mr-1 size-3.5" aria-hidden />}
                        {copiedShare ? "Copied" : "Copy"}
                      </Button>
                    </div>
                  </div>
                </>
              ) : (
                <p className="text-xs text-muted">
                  Configure a primary storefront domain in{" "}
                  <Link href="/settings/domains" className="font-medium text-fg underline underline-offset-4">
                    Settings &gt; Domains
                  </Link>{" "}
                  to generate a shareable discount URL.
                </p>
              )
            ) : (
              <p className="text-xs text-muted">
                Automatic discounts apply directly in the shopper&apos;s cart without a code. You can also build a direct
                buy link under{" "}
                <Link href="/checkout-links/new" className="font-medium text-fg underline underline-offset-4">
                  Checkout links
                </Link>
                .
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setPromoteOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <div className="space-y-4">
        <GovernedFeedback feedback={feedback} />
        {conflict && (
          <div role="alert" className="banner banner-err flex items-center justify-between gap-3">
            <p className="font-medium">This item changed since you opened it</p>
            <button type="button" onClick={() => router.refresh()} className={BUTTON_SECONDARY}>Reload</button>
          </div>
        )}

        <Card title="Discount details">
          <div className="space-y-4">
            <div className={SECTION}>
              <H>Method</H>
              <fieldset disabled={mode === "edit"} className="flex gap-4" role="radiogroup" aria-label="Method">
                <Radio name="method" value="code" current={s.method} onPick={(v) => set({ method: v })}>Discount code</Radio>
                <Radio name="method" value="automatic" current={s.method} onPick={(v) => set({ method: v })}>Automatic discount</Radio>
              </fieldset>
              {isCode ? (
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label htmlFor="disc-code" className="text-xs font-medium text-fg">Discount code</label>
                    {mode === "create" && <button type="button" onClick={() => set({ code: randomCode() })} className="cursor-pointer text-xs text-fg underline underline-offset-4">Generate random code</button>}
                  </div>
                  <input id="disc-code" type="text" required disabled={mode === "edit"} value={s.code} onChange={(e) => set({ code: e.target.value })} placeholder="WELCOME15" className={`${inputCls} font-mono uppercase`} />
                  <p className="mt-1 text-xs text-muted">Customers must enter this code at checkout.</p>
                </div>
              ) : (
                <div>
                  <label htmlFor="disc-title" className="mb-1 block text-xs font-medium text-fg">Title</label>
                  <input id="disc-title" type="text" required value={s.title} onChange={(e) => set({ title: e.target.value })} placeholder="Welcome 15% off" className={inputCls} />
                  <p className="mt-1 text-xs text-muted">Customers will see this in their cart and at checkout.</p>
                </div>
              )}
            </div>

            {(s.type === "product" || s.type === "order") && (
              <div className={SECTION}>
                <H>Discount value</H>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="w-44">
                    <SimpleSelect ariaLabel="Value type" value={s.valueKind} disabled={mode === "edit"} onValueChange={(v) => set({ valueKind: v as "percentage" | "fixed_amount" })}
                      options={[{ value: "percentage", label: "Percentage" }, { value: "fixed_amount", label: "Fixed amount" }]} />
                  </div>
                  <div className="flex w-40 items-center gap-1">
                    {s.valueKind === "fixed_amount" && <span className="text-[13px] text-muted">{currency}</span>}
                    <input aria-label="Discount value" type="number" step="0.01" min="0.01" max={s.valueKind === "percentage" ? 100 : undefined} required value={s.value} onChange={(e) => set({ value: e.target.value })} className={`${inputCls} tabular-nums`} />
                    {s.valueKind === "percentage" && <span className="text-[13px] text-muted">%</span>}
                  </div>
                </div>
              </div>
            )}

            {s.type === "product" && (
              <div className={SECTION}>
                <H>Applies to</H>
                <div className="w-56"><SimpleSelect ariaLabel="Applies to" value={s.appliesTo} onValueChange={(v) => set({ appliesTo: v as "products" | "collections", items: [] })} options={scopeOptions} /></div>
                <ResourcePicker kind={s.appliesTo} label={`Search ${s.appliesTo}`} items={s.items} onChange={(items) => set({ items })} />
              </div>
            )}

            {s.type === "bxgy" && (
              <>
                <div className={SECTION}>
                  <H>Customer buys</H>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="text-[13px] text-muted">Quantity<input aria-label="Buy quantity" type="number" min={1} required value={s.buyQuantity} onChange={(e) => set({ buyQuantity: e.target.value })} className={`${inputCls} mt-1 w-28 tabular-nums`} /></label>
                    <div className="w-56"><span className="mb-1 block text-[13px] text-muted">Any items from</span><SimpleSelect ariaLabel="Buy any items from" value={s.buyAppliesTo} onValueChange={(v) => set({ buyAppliesTo: v as "products" | "collections", buyItems: [] })} options={scopeOptions} /></div>
                  </div>
                  <ResourcePicker kind={s.buyAppliesTo} label={`Search ${s.buyAppliesTo} to buy`} items={s.buyItems} onChange={(buyItems) => set({ buyItems })} />
                </div>
                <div className={SECTION}>
                  <H>Customer gets</H>
                  <p className="text-xs text-muted">Customers must add the quantity of items specified below to their cart.</p>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="text-[13px] text-muted">Quantity<input aria-label="Get quantity" type="number" min={1} required value={s.getQuantity} onChange={(e) => set({ getQuantity: e.target.value })} className={`${inputCls} mt-1 w-28 tabular-nums`} /></label>
                    <div className="w-56"><span className="mb-1 block text-[13px] text-muted">Any items from</span><SimpleSelect ariaLabel="Get any items from" value={s.getAppliesTo} onValueChange={(v) => set({ getAppliesTo: v as "products" | "collections", getItems: [] })} options={scopeOptions} /></div>
                  </div>
                  <ResourcePicker kind={s.getAppliesTo} label={`Search ${s.getAppliesTo} to get`} items={s.getItems} onChange={(getItems) => set({ getItems })} />
                  <H>At a discounted value</H>
                  <Radio name="getValue" value="percentage" current={s.getValue} onPick={(v) => set({ getValue: v })}>Percentage</Radio>
                  {s.getValue === "percentage" && <input aria-label="Get percentage" type="number" step="0.01" min="0.01" max="100" required value={s.getPercent} onChange={(e) => set({ getPercent: e.target.value })} className={`${inputCls} w-32 tabular-nums`} />}
                  <Radio name="getValue" value="free" current={s.getValue} onPick={(v) => set({ getValue: v })}>Free</Radio>
                </div>
              </>
            )}

            {s.type === "shipping" && (
              <>
                <div className={SECTION}>
                  <H>Countries</H>
                  <Radio name="countries" value="all" current={s.countryMode} onPick={(v) => set({ countryMode: v })}>All countries</Radio>
                  <Radio name="countries" value="selected" current={s.countryMode} onPick={(v) => set({ countryMode: v })}>Selected countries</Radio>
                  {s.countryMode === "selected" && (
                    <label className="block text-[13px] text-muted">Country codes, separated by commas
                      <input aria-label="Country codes" required value={s.countryCodes} onChange={(e) => set({ countryCodes: e.target.value })} placeholder="CA, US" className={`${inputCls} mt-1 font-mono uppercase`} />
                    </label>
                  )}
                </div>
                <div className={SECTION}>
                  <H>Shipping rates</H>
                  <Check checked={s.excludeRates} onChange={(v) => set({ excludeRates: v })}>Exclude shipping rates over a certain amount</Check>
                  {s.excludeRates && (
                    <div className="flex w-48 items-center gap-1"><span className="text-[13px] text-muted">{currency}</span><input aria-label="Maximum shipping rate" type="number" step="0.01" min="0" required value={s.maxShipping} onChange={(e) => set({ maxShipping: e.target.value })} className={`${inputCls} tabular-nums`} /></div>
                  )}
                </div>
              </>
            )}

            <div className={SECTION}>
              <H>Eligibility</H>
              <div className="w-56">
                <SimpleSelect ariaLabel="Eligibility" value={s.eligibility} onValueChange={(v) => set({ eligibility: v as "all" | "customers" })}
                  options={[{ value: "all", label: "All customers" }, { value: "customers", label: "Specific customers" }]} />
              </div>
              {s.eligibility === "customers" && <ResourcePicker kind="customers" label="Search customers" items={s.customers} onChange={(customers) => set({ customers })} />}
            </div>

            {s.type !== "bxgy" && (
              <div className={SECTION}>
                <H>Minimum purchase requirements</H>
                <Radio name="minimum" value="none" current={s.minimum} onPick={(v) => set({ minimum: v })}>No minimum requirements</Radio>
                <Radio name="minimum" value="amount" current={s.minimum} onPick={(v) => set({ minimum: v })}>Minimum purchase amount ({currency})</Radio>
                {s.minimum === "amount" && <input aria-label="Minimum amount" type="number" step="0.01" min="0.01" required value={s.minAmount} onChange={(e) => set({ minAmount: e.target.value })} className={`${inputCls} w-40 tabular-nums`} />}
                <Radio name="minimum" value="quantity" current={s.minimum} onPick={(v) => set({ minimum: v })}>Minimum quantity of items</Radio>
                {s.minimum === "quantity" && <input aria-label="Minimum quantity" type="number" min={1} required value={s.minQuantity} onChange={(e) => set({ minQuantity: e.target.value })} className={`${inputCls} w-40 tabular-nums`} />}
              </div>
            )}

            {isCode && (
              <div className={SECTION}>
                <H>Maximum discount uses</H>
                <Check checked={s.limitTotal} onChange={(v) => set({ limitTotal: v })}>Limit number of times this discount can be used in total</Check>
                {s.limitTotal && <input aria-label="Total uses" type="number" min={1} required value={s.usageLimit} onChange={(e) => set({ usageLimit: e.target.value })} className={`${inputCls} w-40 tabular-nums`} />}
                <Check checked={s.oncePerCustomer} onChange={(v) => set({ oncePerCustomer: v })} note="Tracked by email or phone number used at checkout.">Limit to one use per customer</Check>
              </div>
            )}
          </div>
        </Card>

        <Card title="Combinations" description={Object.values(s.combines).some(Boolean) ? undefined : "This discount won't combine with other product, order, or shipping discounts in the customer's cart."}>
          <div className="space-y-2">
            <Check checked={s.combines.product} onChange={(v) => set({ combines: { ...s.combines, product: v } })} note="Multiple can apply per order">Product discounts</Check>
            <Check checked={s.combines.order} onChange={(v) => set({ combines: { ...s.combines, order: v } })} note="Multiple can apply per order">Order discounts</Check>
            <Check checked={s.combines.shipping} onChange={(v) => set({ combines: { ...s.combines, shipping: v } })} note="Only one can apply per order (best value wins)">Shipping discounts</Check>
          </div>
        </Card>

        <Card title="Active dates">
          <div className="space-y-3">
            <label className="block text-[13px] text-muted">Start date and time
              <Input aria-label="Start date and time" type="datetime-local" required value={s.startsAt} onChange={(e) => set({ startsAt: e.target.value })} className="mt-1 w-60" />
            </label>
            <Check checked={s.hasEnd} onChange={(v) => set({ hasEnd: v })}>Set end date</Check>
            {s.hasEnd && (
              <label className="block text-[13px] text-muted">End date and time
                <Input aria-label="End date and time" type="datetime-local" required value={s.endsAt} onChange={(e) => set({ endsAt: e.target.value })} className="mt-1 w-60" />
              </label>
            )}
          </div>
        </Card>
      </div>

      <div className="space-y-4">
        <Card title="Summary">
          <div className="space-y-3 text-[13px]" data-testid="discount-summary">
            <p className="font-medium text-fg">{isCode ? s.code.trim().toUpperCase() || "No discount code yet" : s.title.trim() || "No title yet"}</p>
            <div><p className="text-muted">Type</p><p className="text-fg">{typeName}</p><p className="text-xs text-muted">{{ product: "Product discount", order: "Order discount", bxgy: "Product discount", shipping: "Shipping discount" }[s.type]}</p></div>
            <div><p className="text-muted">Details</p><ul className="list-disc pl-4 text-fg">{details(s).map((d) => <li key={d}>{d}</li>)}</ul></div>
            {mode === "edit" && discount && (
              <div className="border-t border-line pt-2.5">
                <p className="text-muted">Performance</p>
                <p className="text-fg">Used {discount.usedCount} {discount.usedCount === 1 ? "time" : "times"}</p>
                <Link href="/reports/sales-by-discount" className="mt-1 inline-block text-xs font-medium text-fg underline underline-offset-4">
                  View sales by discount report
                </Link>
              </div>
            )}
          </div>
        </Card>
        {mode === "edit" && discount && (
          <Card title="Actions">
            <div className="flex flex-wrap gap-2">
              <Link
                href={`/discounts/new?type=${encodeURIComponent(s.type)}&from=${encodeURIComponent(discount.id)}`}
                className={BUTTON_SECONDARY}
              >
                <CopyPlus className="mr-1.5 size-3.5" aria-hidden />
                Duplicate
              </Link>
              <button type="button" onClick={() => setPromoteOpen(true)} className={BUTTON_SECONDARY}>
                <Share2 className="mr-1.5 size-3.5" aria-hidden />
                Promote
              </button>
            </div>
          </Card>
        )}
        {mode === "edit" && (
          <Card title="Status">
            <Check checked={active} onChange={setActive}>Active</Check>
          </Card>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {mode === "edit" && (
            <button data-archway-action="cm.discount.delete" type="button" disabled={busy !== null} onClick={() => setConfirmDelete(true)} className={`${BUTTON_SECONDARY} text-danger`}>
              {busy === "delete" ? "Deleting…" : "Delete discount"}
            </button>
          )}
          <button type="submit" data-archway-action="cm.discount.save" disabled={busy !== null} className={BUTTON_PRIMARY}>
            {busy === "save" ? "Saving…" : mode === "create" ? "Save discount" : "Save changes"}
          </button>
        </div>
      </div>
    </form>
    </div>
  );
}
