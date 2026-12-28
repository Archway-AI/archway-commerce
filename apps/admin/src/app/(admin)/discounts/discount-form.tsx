"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Check as CheckIcon, ChevronDown, Copy } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../components/page.tsx";
import { LocalDateTimeField } from "../../../components/local-date-time-field.tsx";
import { ResourcePicker } from "../../../components/resource-picker.tsx";
import { useBrowserZone } from "../../../components/use-browser-zone.ts";
import { COMMON_COUNTRIES, countryLabel } from "../../../lib/markets.ts";
import { calendarLabel } from "../../../lib/calendar-label.ts";
import { discountDetails } from "../../../lib/discount-form.ts";
import { SaveBar, requestLeave } from "../../../components/save-bar.tsx";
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
import { SimpleSelect } from "../../../components/ui/select.tsx";
import {
  blankDiscount,
  buildDiscountPayload, discountMoneyProblem, shippingCountryProblem,
  discountPatch,
  discountShareUrl,
  discountStateFrom,
  duplicateDiscountState,
  type DiscountFormState,
} from "../../../lib/discount-form.ts";
import type { DiscountView } from "../../../lib/engine-types.ts";
import { DISCOUNT_TYPES, typeLabel, type DiscountType } from "./discount-info.ts";

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-60";

function Radio<T extends string>({ name, value, current, onPick, children }: { name: string; value: T; current: T; onPick: (v: T) => void; children: ReactNode }) {
  return (
    <label className="flex items-center gap-2 text-sm text-fg">
      <input type="radio" name={name} checked={current === value} onChange={() => onPick(value)} className="size-4 accent-fg" />
      {children}
    </label>
  );
}

function Check({ checked, onChange, children, note }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; note?: string }) {
  return (
    <label className="flex items-start gap-2 text-sm text-fg">
      <SharedCheckbox checked={checked} onCheckedChange={selectedValue => onChange(selectedValue === true)} className="mt-0.5 size-4 accent-fg rounded border-line-strong" />
      <span>{children}{note && <span className="block text-xs text-muted">{note}</span>}</span>
    </label>
  );
}

const SECTION = "space-y-3";
const H = ({ children }: { children: ReactNode }) => <h3 className="text-[13px] font-medium text-fg">{children}</h3>;

function TargetField({ label, items, quantity, children }: {
  label: string;
  items: DiscountFormState["items"];
  quantity?: string;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const validQuantity = quantity === undefined || (Number.isSafeInteger(Number(quantity)) && Number(quantity) > 0);
  const complete = items.length > 0 && validQuantity;
  const summary = items.map(item => item.label === item.id ? "Selected item" : item.label).join(", ");
  return (
    <div className="space-y-1">
      <H>{label}</H>
      {complete && !editing && <button type="button" aria-label={`Edit ${label}`} onClick={() => setEditing(true)}
        className={inputCls + " flex items-center justify-between gap-2 text-left"}>
        <span>{quantity && `${quantity} `}{summary}</span><ChevronDown className="size-3 shrink-0" aria-hidden />
      </button>}
      <div hidden={complete && !editing} className="space-y-2">
        {children}
        {complete && editing && <Button size="sm" variant="secondary" type="button" onClick={() => setEditing(false)}>Done</Button>}
      </div>
    </div>
  );
}

const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("");

export function DiscountForm({
  mode,
  type,
  discount,
  duplicateFrom,
  children,
  storefrontDomain,
  currency,
}: {
  mode: "create" | "edit";
  /** Which of the four discount types this page makes or edits. */
  type: DiscountType;
  discount?: DiscountView | undefined;
  children?: React.ReactNode;
  duplicateFrom?: DiscountView | undefined;
  storefrontDomain?: string | null | undefined;
  currency: string;
}) {
  const router = useRouter();
  const zone = useBrowserZone();
  const formRef = useRef<HTMLFormElement | null>(null);
  const makeInitial = (): DiscountFormState =>
    discount ? discountStateFrom(discount, currency) : blankDiscount(type);
  const [savedState, setSavedState] = useState<DiscountFormState>(makeInitial);
  const [savedActive, setSavedActive] = useState(discount?.active ?? true);
  const [s, setS] = useState<DiscountFormState>(() => duplicateFrom ? duplicateDiscountState(duplicateFrom, currency) : savedState);
  const set = (patch: Partial<DiscountFormState>) => setS((p) => ({ ...p, ...patch }));
  const [active, setActive] = useState(discount?.active ?? true);
  const [version, setVersion] = useState(discount?.version);
  const sending = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [conflict, setConflict] = useState(false);
  const [deleteRefusal, setDeleteRefusal] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [redirectPath, setRedirectPath] = useState("");
  const [copiedShare, setCopiedShare] = useState(false);

  const dirty = active !== savedActive || JSON.stringify(s) !== JSON.stringify(savedState);
  const shareUrl = discountShareUrl(storefrontDomain, s.code || discount?.code, redirectPath);

  function handleDiscard() {
    setS(savedState);
    setShowCombinations(false);
    setActive(savedActive);
    setFeedback(null);
    setConflict(false);
  }

  const isConflict = (res: { status: number; error: string | null }) => res.status === 409 || /version|changed since/i.test(res.error ?? "");
  const canChooseKind = mode === "create" && !duplicateFrom;
  const [choice, setChoice] = useState<DiscountType | null>(null);
  const kindPicker = <div><H>Kind</H>{canChooseKind
    ? <button className={inputCls + " flex items-center justify-between"} type="button" onClick={() => setChoice(s.type)}>{typeLabel(s.type)} <span aria-hidden>⌄</span></button>
    : <p className="text-sm">{typeLabel(s.type)}</p>}</div>;
  const scopeOptions = [{ value: "products", label: "Specific products" }, { value: "collections", label: "Specific collections" }];
  const [additionalLimits, setAdditionalLimits] = useState(false);
  const [showCombinations, setShowCombinations] = useState(false);
  const combines = Object.values(s.combines).some(Boolean);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (sending.current || !dirty) return;
    setFeedback(null);
    setConflict(false);
    const problem = shippingCountryProblem(s) ?? discountMoneyProblem(s, currency);
    if (problem) return setFeedback({ kind: "error", message: problem });
    if (s.type === "product" && s.items.length === 0) { setFeedback({ kind: "error", message: `Choose the ${s.appliesTo} this discount applies to.` }); return; }
    if (s.type === "bxgy" && (s.buyItems.length === 0 || s.getItems.length === 0)) { setFeedback({ kind: "error", message: "Choose what the customer buys and what they get." }); return; }
    if (s.eligibility === "customers" && s.customers.length === 0) { setFeedback({ kind: "error", message: "Choose the customers who can use this discount." }); return; }

    sending.current = true;
    setBusy("save");
    try {
      if (mode === "create") {
        const res = await callAdminApi<DiscountView>("/discounts", { method: "POST", body: { ...buildDiscountPayload(s, currency, mode), active } });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
        } else if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Failed to create discount." });
        } else {
          router.push(`/discounts/${res.data.id}`);
          router.refresh();
        }
      } else if (discount && version !== undefined) {
        const body = discountPatch(discount, savedState, s, currency, active, savedActive, version);
        if (Object.keys(body).length === 1) {
          setFeedback({ kind: "error", message: "No changes to saved fields. Check the values or discard your edits." });
          return;
        }
        const res = await callAdminApi<DiscountView>(`/discounts/${discount.id}`, { method: "PATCH", body });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
        } else if (isConflict(res)) {
          setConflict(true);
        } else if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Failed to update discount." });
        } else {
          setVersion(res.data.version);
          const saved = discountStateFrom(res.data, currency);
          setSavedState(saved);
          setS(latest => latest === s ? saved : latest);
          const savedActiveValue = res.data.active;
          setSavedActive(savedActiveValue);
          setActive(latest => latest === active ? savedActiveValue : latest);
          setFeedback({ kind: "ok", message: "Discount saved." });
          router.refresh();
        }
      }
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!discount || sending.current || version === undefined) return;
    setFeedback(null);
    setConflict(false);
    sending.current = true;
    setBusy("delete");
    try {
      const res = await callAdminApi(`/discounts/${discount.id}?expectedVersion=${version}`, {
        method: "DELETE",
      });
      setConfirmDelete(false);
      if (res.status === 409 && res.error && !/version|changed since|stale/i.test(res.error)) {
        setDeleteRefusal(res.error);
      } else if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (isConflict(res)) {
        setConflict(true);
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Failed to delete discount." });
      } else {
        router.push("/discounts");
        router.refresh();
      }
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  const [customCountries, setCustomCountries] = useState(false);
  const shippingCountries = s.countryCodes.trim().toUpperCase().split(/[\s,]+/).filter(Boolean);
  const singleCountry = shippingCountries.length === 1 && COMMON_COUNTRIES.some(c => c.code === shippingCountries[0]) ? shippingCountries[0] : undefined;
  const extraLimitsItem = <DropdownMenuItem onSelect={() => setAdditionalLimits(value => !value)}>
    {additionalLimits ? "Hide additional limits" : "Additional limits"}
  </DropdownMenuItem>;
  const isCode = s.method === "code";
  const limits = (
        <Card title="Limits" className={mode === "create" ? "strong-card-titles" : ""}>
          <div className="space-y-4">


            {s.type !== "bxgy" && (mode === "create" || additionalLimits || s.minimum !== "none") && (
              <div className="space-y-2">
                {(additionalLimits || s.minimum === "quantity") && <p className="text-xs text-muted">Choose one minimum. Selecting a different minimum replaces the first.</p>}
                <div className="flex flex-wrap items-center gap-1">
                  <Check checked={s.minimum === "amount"} onChange={v => set({ minimum: v ? "amount" : "none" })}>Order is at least</Check>
                  {s.minimum === "amount" && s.type !== "shipping" && <>
                    <span className="text-sm">{currency === "USD" ? "$" : currency}</span>
                    <input aria-label="Minimum amount" type="number" step="0.01" min="0.01" required value={s.minAmount} onChange={(e) => set({ minAmount: e.target.value })}
                      className="w-24 rounded-sm bg-transparent text-sm tabular-nums focus:ring-2 focus:ring-focus [&::-webkit-inner-spin-button]:appearance-none" />
                  </>}
                </div>
                {(additionalLimits || s.minimum === "quantity") && <Check checked={s.minimum === "quantity"} onChange={v => set({ minimum: v ? "quantity" : "none" })}>Minimum quantity of items</Check>}
                {s.minimum === "quantity" && <input aria-label="Minimum quantity" type="number" min={1} required value={s.minQuantity} onChange={(e) => set({ minQuantity: e.target.value })} className={`${inputCls} w-40 tabular-nums`} />}
              </div>
            )}

            {isCode && (
              <div className={SECTION}>

                <Check checked={s.oncePerCustomer} onChange={(v) => set({ oncePerCustomer: v })} note="Tracked by email or phone number used at checkout.">Once per customer</Check>
                <Check checked={s.limitTotal} onChange={(v) => set({ limitTotal: v })}>Limit how often it can be used</Check>
                {s.limitTotal && <label className="grid gap-1 text-xs text-muted">Total uses (at least 1 per code)<input aria-label="Total uses (at least 1 per code)" type="number" min={1} required value={s.usageLimit} onChange={(e) => set({ usageLimit: e.target.value })} className={`${inputCls} w-40 tabular-nums`} /></label>}
              </div>
            )}
            <Check checked={showCombinations || combines} onChange={checked => {
              setShowCombinations(checked);
              if (!checked) set({ combines: { product: false, order: false, shipping: false } });
            }}>Works with other discounts</Check>
            {(showCombinations || combines) && <div className="space-y-2 pl-6">
            <Check checked={s.combines.product} onChange={(v) => set({ combines: { ...s.combines, product: v } })} note="Multiple can apply per order">Product discounts</Check>
            <Check checked={s.combines.order} onChange={(v) => set({ combines: { ...s.combines, order: v } })} note="Multiple can apply per order">Order discounts</Check>
            <Check checked={s.combines.shipping} onChange={(v) => set({ combines: { ...s.combines, shipping: v } })} note="Only one can apply per order (best value wins)">Shipping discounts</Check>
            </div>}
            {(additionalLimits || s.eligibility === "customers") && <div className={SECTION}>
              <H>Eligibility</H>
              <div className="w-56">
                <SimpleSelect ariaLabel="Eligibility" value={s.eligibility} onValueChange={(v) => set({ eligibility: v as "all" | "customers" })}
                  options={[{ value: "all", label: "All customers" }, { value: "customers", label: "Specific customers" }]} />
              </div>
              {s.eligibility === "customers" && <ResourcePicker kind="customers" label="Search customers" items={s.customers} onChange={(customers) => set({ customers })} />}
            </div>}

          </div>
        </Card>
  );
  return (
    <div className="space-y-4">
      <Dialog open={choice !== null} onOpenChange={open => { if (!open) setChoice(null); }}>
        <DialogContent className="max-w-[520px]">
          <DialogHeader>
            <DialogTitle>Choose a discount</DialogTitle>
            <DialogDescription>Choose what the customer gets.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <H>Kind</H>
            <SimpleSelect className="h-9 text-sm font-normal" ariaLabel="Kind" value={choice ?? s.type} options={DISCOUNT_TYPES.map(t => ({ value: t.type, label: t.label }))}
              onValueChange={value => setChoice(value as DiscountType)} />
            <p className="text-[13px] text-muted">Also available: {DISCOUNT_TYPES.filter(t => t.type !== choice).map(t => t.type === "bxgy" ? "buy one and get one" : t.label.toLowerCase()).join(", ")}.</p>
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setChoice(null)}>Cancel</Button>
            <Button type="button" onClick={() => {
              setChoice(null);
              if (choice && choice !== s.type) requestLeave(() => router.push(`/discounts/new?type=${choice}`));
            }}>Continue</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {discount && <Dialog open={Boolean(deleteRefusal)} onOpenChange={open => { if (!open) setDeleteRefusal(""); }}>
        <DialogContent className="max-w-[480px]">
          <DialogHeader><DialogTitle>Could not delete {discount.code || discount.title}</DialogTitle>
            <DialogDescription>{deleteRefusal} You can turn off the discount instead.</DialogDescription>
          </DialogHeader>
          <dl className="flex justify-between px-4 py-2 text-sm"><dt className="text-muted">Uses</dt><dd>{discount.usedCount?.toLocaleString() ?? "—"}</dd></dl>
          <DialogFooter><Button type="button" variant="secondary" onClick={() => setDeleteRefusal("")}>Close</Button></DialogFooter>
        </DialogContent>
      </Dialog>}
      <SaveBar hideDiscard={mode === "create"}
        secondary={mode === "edit" && discount ? (
          <>
          <Button type="button" variant="secondary" disabled={busy !== null || version === undefined} data-archway-action="cm.discount.delete" onClick={() => setConfirmDelete(true)}>Delete</Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="secondary" disabled={busy !== null}>More</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {extraLimitsItem}
              <DropdownMenuItem asChild>
                <Link href={`/discounts/new?type=${encodeURIComponent(s.type)}&from=${encodeURIComponent(discount.id)}`}>Duplicate</Link>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setPromoteOpen(true)}>Promote</DropdownMenuItem>

            </DropdownMenuContent>
          </DropdownMenu></>
        ) : <>
          <Link href="/discounts" className={BUTTON_SECONDARY}>Cancel</Link>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button type="button" variant="secondary">More</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {extraLimitsItem}
              {canChooseKind && <DropdownMenuItem onSelect={() => setChoice(s.type)}>Change kind</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </>}

        dirty={dirty}
        alwaysVisible saving={busy === "save"} disabled={busy !== null || (mode === "edit" && version === undefined)}
        onSave={() => formRef.current?.requestSubmit()}
        onDiscard={handleDiscard}
        saveLabel={active === savedActive ? "Save" : active ? "Save and enable discount" : "Save and disable discount"}
        action="cm.discount.save"
      />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <form ref={formRef} onSubmit={handleSubmit} className={mode === "create" && s.type !== "shipping" && s.type !== "bxgy" ? "contents strong-card-titles" : "contents"}>
        <button hidden type="submit" disabled={busy !== null || !dirty || (mode === "edit" && version === undefined)} />
      <ConfirmDialog
        size="regular" open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete 1 discount?"
        description="Discounts used by orders cannot be deleted. Deletion is permanent. Deactivate it to prevent new uses."
        confirmLabel="Delete discount"
        danger
        busy={busy === "delete"}
        onConfirm={() => void handleDelete()}
      >
        <dl className="flex justify-between gap-3 px-4 py-3 text-sm"><dt className="text-muted">Discount</dt><dd>{discount?.code || discount?.title || "Not known"}</dd></dl>
      </ConfirmDialog>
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
      <div className="min-w-0 space-y-4">
        <GovernedFeedback feedback={feedback} />
        {conflict && (
          <div role="alert" className="banner banner-err flex items-center justify-between gap-3">
            <p className="font-medium">This item changed since you opened it</p>
            <button type="button" onClick={() => window.location.reload()} className={BUTTON_SECONDARY}>Reload</button>
          </div>
        )}

        {discount && version === undefined && <p role="alert">This discount is missing its version. Reload before saving.</p>}
        <Card title="How customers get it" className={mode === "create" ? "strong-card-titles" : ""}>
          <div className="space-y-4">
            <div className={SECTION}>
              <fieldset disabled={mode === "edit"} className="flex flex-wrap gap-4" role="radiogroup" aria-label="Method">
                <Radio name="method" value="code" current={s.method} onPick={(v) => set({ method: v })}>They enter a code</Radio>
                <Radio name="method" value="automatic" current={s.method} onPick={(v) => set({ method: v })}>It applies by itself</Radio>
              </fieldset>
              {isCode ? (
                <div>
                  <label htmlFor="disc-code" className="mb-1.5 block text-[13px] font-medium">Code</label>
                  <div className="flex items-center gap-3">
                    <input id="disc-code" type="text" required disabled={mode === "edit"} value={s.code} onChange={(e) => set({ code: e.target.value })} placeholder="WELCOME15" className={`${inputCls} min-w-0 uppercase`} />
                    {mode === "create" && <Button type="button" variant="outline" className="shrink-0 whitespace-nowrap" onClick={() => set({ code: randomCode() })}>Make a code</Button>}
                  </div>

                </div>
              ) : (
                <div>
                  <label htmlFor="disc-title" className="mb-1 block text-xs font-medium text-fg">Title</label>
                  <input id="disc-title" type="text" required value={s.title} onChange={(e) => set({ title: e.target.value })} placeholder="Welcome 15% off" className={inputCls} />
                  <p className="mt-1 text-xs text-muted">Customers will see this in their cart and at checkout.</p>
                </div>
              )}
            </div>

          </div>
        </Card>
        <Card title="What they get">
          <div className="space-y-4">
            {(s.type === "product" || s.type === "order") && (
              <div className={SECTION}>
                <div className="grid items-end gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <H>Kind</H>
                    <SimpleSelect className="h-9 text-sm font-normal" ariaLabel="Value type" value={s.valueKind} disabled={mode === "edit"} onValueChange={(v) => set({ valueKind: v as "percentage" | "fixed_amount" })}
                      options={[{ value: "percentage", label: "Percent off" }, { value: "fixed_amount", label: "Amount off" }]} />
                  </div>
                  <div className="space-y-1"><H>Amount</H><div className="flex items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 focus-within:ring-2 focus-within:ring-focus">
                    {s.valueKind === "fixed_amount" && <span className="text-[13px] text-muted">{currency}</span>}
                    <input aria-label="Discount value" type="number" step="0.01" min="0.01" max={s.valueKind === "percentage" ? 100 : undefined} required value={s.value} onChange={(e) => set({ value: e.target.value })} className="w-full min-w-0 appearance-none bg-transparent py-1.5 text-sm tabular-nums outline-none [&::-webkit-inner-spin-button]:appearance-none" />
                    {s.valueKind === "percentage" && <span className="text-[13px] text-muted">%</span>}
                  </div></div>
                </div>
              </div>
            )}

            {s.type === "order" && <div><H>Applies to</H><div className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-2 text-sm">Entire order</div></div>}
            {s.type === "product" && (
              <div className={SECTION}>
                <TargetField label="Applies to" items={s.items}>
                  <div className="w-56"><SimpleSelect ariaLabel="Applies to" value={s.appliesTo} onValueChange={(v) => set({ appliesTo: v as "products" | "collections", items: [] })} options={scopeOptions} /></div>
                  <ResourcePicker kind={s.appliesTo} label={`Search ${s.appliesTo}`} items={s.items} onChange={(items) => set({ items })} />
                </TargetField>
              </div>
            )}

            {s.type === "bxgy" && (
              <>
                {kindPicker}
                <div className={SECTION}>
                  <TargetField label="Customer buys" items={s.buyItems} quantity={s.buyQuantity}>
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="text-[13px] text-muted">Quantity<input aria-label="Buy quantity" type="number" min={1} required value={s.buyQuantity} onChange={(e) => set({ buyQuantity: e.target.value })} className={`${inputCls} mt-1 w-28 tabular-nums`} /></label>
                      <div className="w-56"><span className="mb-1.5 block text-[13px] font-medium text-muted">Any items from</span><SimpleSelect ariaLabel="Buy any items from" value={s.buyAppliesTo} onValueChange={(v) => set({ buyAppliesTo: v as "products" | "collections", buyItems: [] })} options={scopeOptions} /></div>
                    </div>
                    <ResourcePicker kind={s.buyAppliesTo} label={`Search ${s.buyAppliesTo} to buy`} items={s.buyItems} onChange={(buyItems) => set({ buyItems })} />
                  </TargetField>
                </div>
                <div className={SECTION}>
                  <TargetField label="Customer gets" items={s.getItems} quantity={s.getQuantity}>
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="text-[13px] text-muted">Quantity<input aria-label="Get quantity" type="number" min={1} required value={s.getQuantity} onChange={(e) => set({ getQuantity: e.target.value })} className={`${inputCls} mt-1 w-28 tabular-nums`} /></label>
                      <div className="w-56"><span className="mb-1.5 block text-[13px] font-medium text-muted">Any items from</span><SimpleSelect ariaLabel="Get any items from" value={s.getAppliesTo} onValueChange={(v) => set({ getAppliesTo: v as "products" | "collections", getItems: [] })} options={scopeOptions} /></div>
                    </div>
                    <ResourcePicker kind={s.getAppliesTo} label={`Search ${s.getAppliesTo} to get`} items={s.getItems} onChange={(getItems) => set({ getItems })} />
                  </TargetField>
                  <p className="text-[13px] text-dim">Customers must add the {s.getValue === "free" ? "free" : "discounted"} items to their cart themselves.</p>
                  <H>Discount</H>
                  <SimpleSelect className="h-9 text-sm font-normal" ariaLabel="Discount" value={s.getValue} onValueChange={value => set({ getValue: value as "free" | "percentage" })} options={[{ value: "free", label: "Free" }, { value: "percentage", label: "Percent off" }]} />
                  {s.getValue === "percentage" && <input aria-label="Get percentage" type="number" step="0.01" min="0.01" max="100" required value={s.getPercent} onChange={(e) => set({ getPercent: e.target.value })} className={`${inputCls} w-32 tabular-nums`} />}
                </div>
              </>
            )}

            {s.type === "shipping" && (
              <>
                <div className={SECTION}>
                  {kindPicker}
                  <H>Countries</H>
                  <SimpleSelect className="h-9 text-sm font-normal" ariaLabel="Countries" value={s.countryMode === "all" ? "all" : (customCountries ? "selected" : singleCountry ?? "selected")}
                    options={[{ value: "all", label: "All countries" }, ...COMMON_COUNTRIES.map(c => ({ value: c.code, label: c.name })), { value: "selected", label: "Selected countries" }]}
                    onValueChange={value => { setCustomCountries(value === "selected"); set(value === "all" ? { countryMode: "all" } : { countryMode: "selected", countryCodes: value === "selected" ? s.countryCodes : value }); }} />
                  {s.countryMode === "selected" && (customCountries || !singleCountry) && (
                    <label className="block text-[13px] text-muted">Two-letter country codes, separated by commas
                      <input aria-label="Country codes" required value={s.countryCodes} onChange={(e) => set({ countryCodes: e.target.value })} placeholder="CA, US" className={`${inputCls} mt-1 font-mono uppercase`} />
                    </label>
                  )}
                </div>
                <div className={SECTION}>
                  <label className="grid gap-1 text-[13px] font-medium [&_input]:font-normal">Minimum order
                    <span className="relative">
                      {currency === "USD" && s.minimum === "amount" && s.minAmount && (
                        <span aria-hidden className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm font-normal">$</span>
                      )}
                      <input aria-label="Minimum amount" type="number" step="0.01" min="0.01" required={s.minimum === "amount"}
                        placeholder={currency === "USD" ? "$150.00" : currency} value={s.minimum === "amount" ? s.minAmount : ""} onChange={event => set({ minimum: "amount", minAmount: event.target.value })}
                        className={inputCls + (currency === "USD" && s.minimum === "amount" && s.minAmount ? " pl-6!" : "")} />
                    </span>
                  </label>
                  <Check checked={s.excludeRates} onChange={(v) => set({ excludeRates: v })}>Exclude shipping rates over a certain amount</Check>
                  {s.excludeRates && (
                    <div className="flex w-48 items-center gap-1"><span className="text-[13px] text-muted">{currency}</span><input aria-label="Maximum shipping rate" type="number" step="0.01" min="0" required value={s.maxShipping} onChange={(e) => set({ maxShipping: e.target.value })} className={`${inputCls} tabular-nums`} /></div>
                  )}
                </div>
              </>
            )}

          </div>
        </Card>
        {mode === "create" && limits}

      </div>
      <div className="min-w-0 space-y-4 lg:col-start-2 lg:row-span-2 lg:row-start-1">
        <Card title="Dates" className={mode === "create" ? "strong-card-titles" : ""}>
          <div className="space-y-3">
            <LocalDateTimeField label="Starts" inputLabel="Start date and time" required value={s.startsAt} onChange={startsAt => set({ startsAt })} />
            <LocalDateTimeField label="Ends" inputLabel="End date and time" placeholder="No end date" value={s.hasEnd ? s.endsAt : ""}
              onChange={endsAt => set({ endsAt, hasEnd: Boolean(endsAt) })} />
            <p className="text-xs text-muted">{zone}</p>
          </div>
        </Card>
        {mode === "edit" && limits}
        <Card title="Summary">
          <div className="space-y-3 break-words text-[13px]" data-testid="discount-summary">
            {s.type === "bxgy" || s.type === "shipping" ? <dl className="space-y-2">
              {(s.type === "bxgy" ? [
                ["Buys", [s.buyQuantity, ...s.buyItems.map(item => item.label)].join(" ")],
                ["Gets", [s.getQuantity, s.getValue === "free" ? "free" : `${s.getPercent}% off`, ...s.getItems.map(item => item.label)].join(" ")],
              ] : [
                ["Discount", "Free shipping"],
                ["Country", s.countryMode === "all" ? "All countries" : shippingCountries.map(countryLabel).join(", ") || "Choose countries"],
                ["Minimum order", s.minimum === "amount" ? `${currency === "USD" ? "$" : currency + " "}${s.minAmount || "…"}` : s.minimum === "quantity" ? `${s.minQuantity} items` : "None"],
              ]).map(([label, value]) => <div key={label} className="flex justify-between gap-3"><dt className="text-muted">{label}</dt><dd>{value}</dd></div>)}
            </dl> : <>
              <p>{isCode ? `Customers who enter ${s.code.trim().toUpperCase() || "the code"}` : "Eligible customers"} get {s.value ? (s.valueKind === "percentage" ? `${s.value}% off` : `${currency} ${s.value} off`) : "the discount"}{s.type === "product" && s.items.length ? ` ${s.items.map(item => item.label).join(", ")}` : ""}.</p>
              <p className="text-muted">{[
                ...discountDetails(s, zone, currency).filter(detail =>
                  /^(Minimum purchase|Limit of |One use|Combines with|[0-9]+ customers?)/.test(detail)).map(detail =>
                  s.minimum === "amount" && detail.startsWith("Minimum purchase of ") ? `Orders of ${currency === "USD" ? "$" : currency + " "}${s.minAmount || "…"} or more` : detail),
                s.startsAt && `${calendarLabel(s.startsAt.slice(0, 10))}${s.hasEnd && s.endsAt ? " to " + calendarLabel(s.endsAt.slice(0, 10)) : ""}`,
              ].filter(Boolean).join(". ")}</p>
            </>}
            {mode === "edit" && discount && (
              <div className="border-t border-line pt-2.5">
                <p className="text-muted">Performance</p>
                <p className="text-fg">{isCode ? "Primary code used" : "Used"} {discount.usedCount} {discount.usedCount === 1 ? "time" : "times"}</p>
                <Link href="/reports/sales-by-discount" className="mt-1 inline-block text-xs font-medium text-fg underline underline-offset-4">
                  View sales by discount report
                </Link>
              </div>
            )}
          </div>
        </Card>
        {mode === "edit" && (
          <Card title="Status">
            <Check checked={active} onChange={setActive}>Active</Check>
          </Card>
        )}
      </div>
      </form>
      {children && <div className="min-w-0 lg:col-start-1 lg:row-start-2">{children}</div>}
      </div>
    </div>
  );
}
