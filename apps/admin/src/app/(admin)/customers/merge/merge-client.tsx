"use client";

import { DialogFooter } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AnnounceMerge } from "../merge-result.tsx";
import { useContext, useEffect, useId, useState } from "react";
import { X } from "lucide-react";
import { Card } from "../../../../components/ui.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import {
  customerLabel,
  customerName,
  defaultOwner,
  describeMoved,
  failureMessage,
  formatAddress,
  mergeOverrideFields,
  mergePreviewQuery,
  splitMergeErrors,
  userErrorsOf,
  valuesDiffer,
  type AddressLike,
  type MergeChoices,
} from "../../../../lib/customer-depth-helpers.ts";
import { Button } from "../../../../components/ui/button.tsx";
import { Combobox } from "../../../../components/ui/combobox.tsx";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { LeaveGuard } from "../../../../components/save-bar.tsx";

type ListedCustomer = {
  id: string;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  redacted?: boolean;
};
/** Which of the two customers the resulting default address is saved on today; the kept customer when it is on neither (an address both have). */
function defaultAddressOwner(addressId: string | undefined, a: CustomerDetail, b: CustomerDetail, keptId: string) {
  if (!addressId) return keptId;
  if (a.addresses?.some((x) => x.id === addressId)) return a.id;
  if (b.addresses?.some((x) => x.id === addressId)) return b.id;
  return keptId;
}
type CustomerDetail = ListedCustomer & {
  addresses?: { id: string }[];
  phone?: string | null;
  note?: string | null;
  tags?: string[];
  defaultAddress?: (AddressLike & { id?: string }) | null;
};
type MergePreview = {
  resultingCustomerId: string;
  customerMergeErrors: { errorFields: string[]; message: string }[];
  defaultFields: {
    firstName: string | null;
    lastName: string | null;
    phoneNumber: { phoneNumber: string } | null;
    defaultAddress: { id: string } | null;
    note: string | null;
    tags: string[];
  };
  blockingFields: { note: string | null; tags: string[] };
};
type MergeResult = { resultingCustomerId: string; moved?: Record<string, unknown> };
type ListPage = { customers: ListedCustomer[]; pageInfo?: { hasNextPage: boolean; nextCursor: string | null } };

const LIST_PAGE = 100;
const LIST_PAGES = 5;
const MAX_TAGS = 250;

const plainButton =
  "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50";
const primaryButton =
  "rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50";
const inputClass =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg placeholder:text-dim";

function fetchListPage(cursor: string | null) {
  return callAdminApi<ListPage>(`/customers?limit=${LIST_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
}

export function MergeClient({
  initialOneId,
  initialTwoId,
}: {
  initialOneId?: string | undefined;
  initialTwoId?: string | undefined;
}) {
  const [customers, setCustomers] = useState<ListedCustomer[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [aId, setAId] = useState("");
  const [bId, setBId] = useState("");
  const [choices, setChoices] = useState<MergeChoices>({});
  const [noteDraft, setNoteDraft] = useState("");
  const [noteTouched, setNoteTouched] = useState(false);
  const [tagDraft, setTagDraft] = useState<string[] | null>(null);
  const [previewTick, setPreviewTick] = useState(0);
  const [detailsResult, setDetailsResult] = useState<{ key: string; a?: CustomerDetail; b?: CustomerDetail; error?: string } | null>(null);
  const [previewResult, setPreviewResult] = useState<{ pairKey: string; query: string; preview?: MergePreview; error?: string } | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [submittedQuery, setSubmittedQuery] = useState<string | null>(null);
  const announce = useContext(AnnounceMerge);
  const router = useRouter();
  const [done, setDone] = useState<{ keptId: string; keptName: string; removedName: string; moved: string[] } | null>(null);

  // The customers to pick from: up to five pages of 100. A customer that was redacted has no name, so it is left out.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const all: ListedCustomer[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < LIST_PAGES; i++) {
        const res = await fetchListPage(cursor);
        if (cancelled) return;
        if (!res.ok || !res.data) {
          if (all.length === 0) {
            setListError(failureMessage(res.data, res.error, "Customers could not be loaded."));
            return;
          }
          break;
        }
        all.push(...res.data.customers.filter((c) => !c.redacted));
        cursor = res.data.pageInfo?.hasNextPage ? (res.data.pageInfo.nextCursor ?? null) : null;
        if (!cursor) break;
      }
      for (const seedId of [initialOneId, initialTwoId]) {
        if (seedId && !all.some((c) => c.id === seedId)) {
          const one = await callAdminApi<CustomerDetail>(`/customers/${encodeURIComponent(seedId)}`);
          if (cancelled) return;
          if (one.ok && one.data && !one.data.redacted) all.push(one.data);
          else setListError("A selected customer is unavailable. Choose a different customer.");
        }
      }
      all.sort((x, y) => customerLabel(x).localeCompare(customerLabel(y)));
      setCustomers(all);
      if (initialOneId && all.some((c) => c.id === initialOneId)) setAId(initialOneId);
      if (initialTwoId && initialTwoId !== initialOneId && all.some((c) => c.id === initialTwoId)) setBId(initialTwoId);
    })();
    return () => {
      cancelled = true;
    };
  }, [initialOneId, initialTwoId]);

  const pairKey = aId && bId && aId !== bId ? `${aId}|${bId}` : null;

  // Both customers in full: the preview holds ids and results, not the email, phone or address each customer has today.
  useEffect(() => {
    if (!pairKey) return;
    let cancelled = false;
    (async () => {
      const [ra, rb] = await Promise.all([
        callAdminApi<CustomerDetail>(`/customers/${encodeURIComponent(aId)}`),
        callAdminApi<CustomerDetail>(`/customers/${encodeURIComponent(bId)}`),
      ]);
      if (cancelled) return;
      if (!ra.ok || !rb.ok || !ra.data || !rb.data) {
        setDetailsResult({ key: pairKey, error: "The customers could not be loaded." });
        return;
      }
      setDetailsResult({ key: pairKey, a: ra.data, b: rb.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [pairKey, aId, bId]);

  const previewQuery = pairKey ? mergePreviewQuery(aId, bId, choices) : null;

  // The preview again each time a choice changes: the engine decides who is kept, so the page never works that out itself.
  useEffect(() => {
    if (!pairKey || !previewQuery) return;
    let cancelled = false;
    (async () => {
      const res = await callAdminApi<MergePreview>(`/customers/merge-preview?${previewQuery}`);
      if (cancelled) return;
      if (!res.ok || !res.data) {
        // Keep the last good preview for this pair on screen, so a person can undo the choice that the engine refused.
        const message = failureMessage(res.data, res.error, "The preview could not be loaded.");
        setPreviewResult((prev) => ({
          pairKey,
          query: previewQuery,
          error: message,
          ...(prev && prev.pairKey === pairKey && prev.preview ? { preview: prev.preview } : {}),
        }));
        return;
      }
      setPreviewResult({ pairKey, query: previewQuery, preview: res.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [pairKey, previewQuery, previewTick]);

  // A note typed by hand reaches the preview half a second after the last key.
  useEffect(() => {
    if (!noteTouched) return;
    const timer = setTimeout(() => setChoices((c) => (c.note === noteDraft ? c : { ...c, note: noteDraft })), 500);
    return () => clearTimeout(timer);
  }, [noteDraft, noteTouched]);

  const details = detailsResult && detailsResult.key === pairKey ? detailsResult : null;
  const shown = previewResult && previewResult.pairKey === pairKey ? previewResult : null;
  const preview = shown?.preview;
  const refreshing = Boolean(previewQuery && shown && shown.query !== previewQuery);
  const a = details?.a;
  const b = details?.b;

  function resetChoices() {
    setChoices({});
    setNoteDraft("");
    setNoteTouched(false);
    setTagDraft(null);
    setFeedback(null);
    setSubmittedQuery(null);
  }

  function pick(which: "a" | "b", id: string) {
    if (which === "a") setAId(id);
    else setBId(id);
    resetChoices();
  }

  function choose(key: "email" | "firstName" | "lastName" | "phone" | "defaultAddress", id: string) {
    setChoices((c) => ({ ...c, [key]: id }));
    setFeedback(null);
    setSubmittedQuery(null);
  }

  const kept = preview && a && b ? (preview.resultingCustomerId === a.id ? a : preview.resultingCustomerId === b.id ? b : null) : null;
  const removed = kept && a && b ? (kept === a ? b : a) : null;
  const { blockers, needsChoice } = splitMergeErrors(preview?.customerMergeErrors ?? []);
  const canMerge =
    Boolean(preview && kept && removed) &&
    (!noteTouched || choices.note === noteDraft) &&
    (!tagDraft || tagDraft.length <= MAX_TAGS) &&
    !refreshing &&
    !shown?.error &&
    !busy &&
    (preview?.customerMergeErrors.length ?? 0) === 0 &&
    submittedQuery !== previewQuery;

  async function merge() {
    if (!kept || !removed || !canMerge) return;
    setBusy(true);
    setFeedback(null);
    try {
      const overrideFields = mergeOverrideFields(choices);
      const res = await callAdminApi<MergeResult>("/customers/merge", {
        method: "POST",
        body: { customerOneId: aId, customerTwoId: bId, ...(overrideFields ? { overrideFields } : {}) },
        idempotencyKey: crypto.randomUUID(),
      });
      setConfirmOpen(false);
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
        setSubmittedQuery(previewQuery);
        return;
      }
      if (!res.ok || !res.data) {
        const messages = userErrorsOf(res.data).map((e) => e.message);
        setFeedback({ kind: "error", message: messages.length ? messages.join(" ") : failureMessage(res.data, res.error, "The customers could not be merged.") });
        setPreviewTick((n) => n + 1);
        return;
      }
      const survivor = res.data.resultingCustomerId === kept.id ? kept : res.data.resultingCustomerId === removed.id ? removed : null;
      if (!survivor || res.status === 202) {
        setFeedback({ kind: "unknown", message: "Could not confirm which customer was kept. Check Customers before trying again." });
        return;
      }
      setCustomers(current => current?.filter(c => c.id !== (survivor === kept ? removed : kept).id) ?? null);
      const result = {
        keptId: survivor.id,
        keptName: customerLabel(survivor).replace(/ \(([^()]+)\)$/, ", $1"),
        removedName: customerLabel(survivor === kept ? removed : kept),
        moved: describeMoved(res.data.moved),
      };
      setDone(result);
      if (announce) {
        announce(result);
        router.replace("/customers");
        router.refresh();
      }
    } catch {
      setConfirmOpen(false);
      setFeedback({ kind: "unknown", message: "Merge unconfirmed. Check Customers before trying again." });
    } finally {
      setBusy(false);
    }
  }

  function startOver() {
    setDone(null);
    setAId("");
    setBId("");
    resetChoices();
  }

  if (done) {
    return (
      <div className="space-y-4">
        <div role="status" className="banner banner-ok flex flex-wrap items-center gap-3">
          <p className="font-medium text-fg">Customers merged</p>
          <p className="mt-0.5 text-xs text-muted">
            Kept {done.keptName}. Merged from {done.removedName}.
            {done.moved.length > 0 && ` Moved over: ${done.moved.join(", ")}.`}
          </p>
          <Link
            href={`/customers/${done.keptId}`}
            className={`ml-auto ${plainButton}`}
          >
            Open customer
          </Link>
        </div>
        <Link href="/customers" className="mr-4 text-sm underline">All customers</Link>
        <button type="button" onClick={startOver} className={plainButton}>
          Merge two more customers
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <LeaveGuard dirty={noteTouched || tagDraft !== null || Object.keys(choices).length > 0} />
      <Card title="1. Choose two customers" description="The customer you keep takes over the other one's orders, addresses, store credit and consent history.">
        {listError && (
          <p role="alert" className="text-xs text-danger">
            {listError}
          </p>
        )}
        {!customers && !listError && <p className="text-xs text-muted">Loading customers…</p>}
        {customers && (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              <CustomerPicker title="First customer" customers={customers} value={aId} otherId={bId} onChange={(id) => pick("a", id)} />
              <CustomerPicker title="Second customer" customers={customers} value={bId} otherId={aId} onChange={(id) => pick("b", id)} />
            </div>
            <p className="mt-3 text-xs text-muted">
              {customers.length >= LIST_PAGE * LIST_PAGES
                ? `Showing the first ${customers.length} customers. Search by name or email to narrow the list.`
                : `${customers.length} ${customers.length === 1 ? "customer" : "customers"}. Search by name or email to narrow the list.`}
            </p>
            {aId && bId && aId === bId && (
              <p role="alert" className="mt-2 text-xs text-danger">
                Choose two different customers.
              </p>
            )}
          </>
        )}
      </Card>

      {pairKey && (
        <div aria-live="polite">
          {detailsResult && detailsResult.key === pairKey && detailsResult.error && (
            <p role="alert" className="text-xs text-danger">
              {detailsResult.error}
            </p>
          )}
          {!details && <p className="text-xs text-muted">Loading the two customers…</p>}
          {details && shown?.error && (
            <p role="alert" className="text-xs text-danger">
              {shown.error}
            </p>
          )}
          {details && !shown && <p className="text-xs text-muted">Preparing the preview…</p>}
        </div>
      )}

      {a && b && preview && !kept && <p role="alert">The preview did not identify a customer to keep.</p>}
      {a && b && preview && kept && removed && (
        <>
          <div role="status" className="rounded-lg border border-line bg-surface-subtle p-3 text-sm">
            <strong>{customerLabel(kept)} will be kept.</strong>
            <p className="mt-0.5 text-xs">
              {customerLabel(removed)} will be deleted. Choosing the other customer&apos;s email below keeps that customer instead.
            </p>
          </div>

          {blockers.length > 0 && (
            <div role="alert" className="banner banner-err">
              <p className="font-medium">These customers can&apos;t be merged yet</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
                {blockers.map((e) => (
                  <li key={e.message}>{e.message}</li>
                ))}
              </ul>
            </div>
          )}

          <Card
            flush
            title="2. Choose what to keep"
            className={refreshing ? "opacity-70" : ""}
          >
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full table-fixed sm:min-w-[34rem] wrap-anywhere [&_tr>:first-child]:pl-4 [&_tr>:last-child]:pr-4 text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th scope="col" className="w-[28%] py-2 pr-3 font-medium sm:w-44">
                      Field
                    </th>
                    <th scope="col" className="py-2 pr-3 font-medium">
                      {customerName(a)}
                      {kept === a && ", kept"}
                    </th>
                    <th scope="col" className="py-2 font-medium">
                      {customerName(b)}
                      {kept === b && ", kept"}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  <ChoiceRow
                    label="Email"
                    a={a}
                    b={b}
                    aValue={a.email}
                    bValue={b.email}
                    selected={choices.email ?? preview.resultingCustomerId}
                    onChoose={(id) => choose("email", id)}
                    hint="This email decides which customer is kept."
                    forceChoice
                  />
                  <ChoiceRow
                    label="First name"
                    a={a}
                    b={b}
                    aValue={a.firstName}
                    bValue={b.firstName}
                    selected={choices.firstName ?? defaultOwner(preview.defaultFields.firstName, { id: a.id, value: a.firstName }, { id: b.id, value: b.firstName })}
                    onChoose={(id) => choose("firstName", id)}
                  />
                  <ChoiceRow
                    label="Last name"
                    a={a}
                    b={b}
                    aValue={a.lastName}
                    bValue={b.lastName}
                    selected={choices.lastName ?? defaultOwner(preview.defaultFields.lastName, { id: a.id, value: a.lastName }, { id: b.id, value: b.lastName })}
                    onChoose={(id) => choose("lastName", id)}
                  />
                  <ChoiceRow
                    label="Phone"
                    a={a}
                    b={b}
                    aValue={a.phone}
                    bValue={b.phone}
                    selected={choices.phone ?? defaultOwner(preview.defaultFields.phoneNumber?.phoneNumber ?? null, { id: a.id, value: a.phone }, { id: b.id, value: b.phone })}
                    onChoose={(id) => choose("phone", id)}
                  />
                  <ChoiceRow
                    label="Default address"
                    a={a}
                    b={b}
                    aValue={formatAddress(a.defaultAddress)}
                    bValue={formatAddress(b.defaultAddress)}
                    selected={choices.defaultAddress ?? defaultAddressOwner(preview.defaultFields.defaultAddress?.id, a, b, preview.resultingCustomerId)}
                    onChoose={(id) => choose("defaultAddress", id)}
                    bothRequired
                  />
                  <NoteRow
                    a={a}
                    b={b}
                    resulting={preview.defaultFields.note}
                    clash={preview.blockingFields.note !== null || noteTouched}
                    draft={noteDraft}
                    onDraft={(text) => {
                      setNoteDraft(text);
                      setNoteTouched(true);
                    }}
                    message={needsChoice.find((e) => /note/i.test(e.message))?.message ?? null}
                  />
                  <TagsRow
                    resulting={preview.defaultFields.tags}
                    tooMany={preview.blockingFields.tags.length > 0}
                    editable={tagDraft ?? choices.tags ?? preview.blockingFields.tags}
                    onChange={(tags) => {
                      // The engine refuses more than 250 tags, so a longer list stays on this page until enough are removed.
                      setTagDraft(tags);
                      if (tags.length <= MAX_TAGS) setChoices((c) => ({ ...c, tags }));
                    }}
                    message={needsChoice.find((e) => /tag/i.test(e.message))?.message ?? null}
                  />
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="3. What will happen">
            <ul className="space-y-1 text-sm text-fg">
              <li>Orders, draft orders and subscriptions of {customerName(removed)} move to {customerName(kept)}.</li>
              <li>Saved addresses move over. An address that already exists is not copied twice.</li>
              <li>Store credit balances add together.</li>
              <li>
                Comments and consent history move over. {customerName(kept)}&apos;s email marketing consent stays as it is.
              </li>
              <li>
                {customerLabel(removed)} is deleted. <strong>This cannot be undone.</strong>
              </li>
            </ul>
          </Card>

          <GovernedFeedback feedback={feedback} />

          <TitleSlot>
            <Link href="/customers" className={`inline-flex items-center justify-center ${plainButton}`}>
              Cancel
            </Link>
            <button type="button" disabled={!canMerge} onClick={() => setConfirmOpen(true)} className={primaryButton}>
              Merge customers
            </button>
          </TitleSlot>
        </>
      )}

      {!preview && feedback && <GovernedFeedback feedback={feedback} />}

      <ModalDialog open={confirmOpen} onClose={() => (busy ? undefined : setConfirmOpen(false))} title="Merge customers?">
        {kept && removed && (
          <div>
            <p className="text-sm text-muted wrap-anywhere">
              Orders, addresses, store credit and consent history move before {customerLabel(removed)} is deleted. You cannot undo this. The merge needs an owner&apos;s approval and may have to wait.
            </p>
            <MergeIdentities kept={kept} removed={removed} />
            <DialogFooter>
              <button type="button" disabled={busy} onClick={() => setConfirmOpen(false)} className={plainButton}>
                Cancel
              </button>
              <Button type="button" variant="destructive" disabled={!canMerge} onClick={merge}>
                {busy ? "Merging…" : "Merge customers"}
              </Button>
            </DialogFooter>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}

function CustomerPicker({
  title,
  customers,
  value,
  otherId,
  onChange,
}: {
  title: string;
  customers: ListedCustomer[];
  value: string;
  otherId: string;
  onChange: (id: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-[13px] font-medium">{title}</p>
      <Combobox ariaLabel={title} value={value} onChange={onChange} placeholder="Choose a customer"
        searchPlaceholder="Search by name or email" emptyText="No customers match"
        options={customers.filter(c => c.id !== otherId).map(c => ({ value: c.id, label: customerLabel(c) }))} />
    </div>
  );
}

function ChoiceRow({
  label,
  a,
  b,
  aValue,
  bValue,
  selected,
  onChoose,
  hint,
  forceChoice,
  bothRequired,
}: {
  label: string;
  a: CustomerDetail;
  b: CustomerDetail;
  aValue: string | null | undefined;
  bValue: string | null | undefined;
  selected: string | null;
  onChoose: (customerId: string) => void;
  hint?: string;
  forceChoice?: boolean;
  /** Ask only when both customers have a value: the merge keeps the one address that exists, whatever is chosen. */
  bothRequired?: boolean;
}) {
  const differs = valuesDiffer(aValue, bValue);
  const asks = forceChoice || (differs && (!bothRequired || (Boolean(aValue?.trim()) && Boolean(bValue?.trim()))));
  return (
    <tr>
      <th scope="row" className="py-3 pr-3 align-top text-sm font-medium! text-fg">
        {label}
        {hint && <span className="mt-1 block text-[11px] font-normal text-dim">{hint}</span>}
      </th>
      {asks ? (
        [a, b].map((c) => (
          <td key={c.id} className="py-3 pr-3 align-top">
            <label className="flex cursor-pointer items-start gap-2 max-sm:flex-col max-sm:gap-1">
              <input
                type="radio"
                name={`choice-${label}`}
                checked={selected === c.id}
                onChange={() => onChoose(c.id)}
                className="mt-1 accent-primary"
              />
              <span className="min-w-0 max-w-full wrap-anywhere text-fg">
                {(c === a ? aValue : bValue)?.trim() || <span className="text-muted">Not set</span>}
                <span className="sr-only">
                  {" "}
                  — keep {label.toLowerCase()} of {customerName(c)}
                </span>
              </span>
            </label>
          </td>
        ))
      ) : (
        <td colSpan={2} className="py-3 text-fg">
          {aValue?.trim() || bValue?.trim() || <span className="text-muted">Not set</span>}
          {!differs && aValue?.trim() && <span className="ml-2 text-xs text-muted">Same on both</span>}
        </td>
      )}
    </tr>
  );
}

function NoteRow({
  a,
  b,
  resulting,
  clash,
  draft,
  onDraft,
  message,
}: {
  a: CustomerDetail;
  b: CustomerDetail;
  resulting: string | null;
  clash: boolean;
  draft: string;
  onDraft: (text: string) => void;
  message: string | null;
}) {
  const id = useId();
  const aNote = a.note?.trim() ?? "";
  const bNote = b.note?.trim() ?? "";
  return (
    <tr>
      <th scope="row" className="py-3 pr-3 align-top text-sm font-medium! text-fg">
        Note
      </th>
      {clash ? (
        <td colSpan={2} className="py-3">
          <p className="text-xs text-muted">{message ?? "Choose which note to keep, or write a new one."}</p>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {[
              { c: a, text: aNote },
              { c: b, text: bNote },
            ].map(({ c, text }) => (
              <div key={c.id} className="rounded-[var(--radius-md)] border border-line p-2">
                <p className="whitespace-pre-wrap break-words text-xs text-fg">{text || "No note"}</p>
                <button type="button" disabled={!text} onClick={() => onDraft(text)} className={`${plainButton} mt-2`}>
                  Keep {customerName(c)}&apos;s note
                </button>
              </div>
            ))}
          </div>
          <button type="button" onClick={() => onDraft([aNote, bNote].filter(Boolean).join("\n\n"))} className={`${plainButton} mt-2`}>
            Keep both notes
          </button>
          <label htmlFor={`${id}-note`} className="mb-1 mt-3 block text-[13px] font-medium text-fg">
            Note for the merged customer
          </label>
          <textarea
            id={`${id}-note`}
            value={draft}
            onChange={(e) => onDraft(e.target.value)}
            rows={3}
            maxLength={5000}
            className={inputClass}
          />
        </td>
      ) : (
        <td colSpan={2} className="py-3 text-fg">
          {resulting?.trim() ? <span className="whitespace-pre-wrap break-words">{resulting}</span> : <span className="text-[13px] text-muted">No note</span>}
        </td>
      )}
    </tr>
  );
}

function TagsRow({
  resulting,
  tooMany,
  editable,
  onChange,
  message,
}: {
  resulting: string[];
  tooMany: boolean;
  editable: string[];
  onChange: (tags: string[]) => void;
  message: string | null;
}) {
  const list = tooMany ? editable : resulting;
  return (
    <tr>
      <th scope="row" className="py-3 pr-3 align-top text-sm font-medium! text-fg">
        Tags
      </th>
      <td colSpan={2} className="py-3">
        {tooMany ? (
          <p className="mb-2 text-xs text-muted">
            {message ?? `The two customers have more than ${MAX_TAGS} tags together.`} Remove tags until {MAX_TAGS} or fewer are left.{" "}
            <span className="text-fg">
              {list.length} of {MAX_TAGS} tags
            </span>
          </p>
        ) : (
          <p className="mb-2 text-xs text-muted">The merged customer gets the tags of both customers.</p>
        )}
        {list.length === 0 ? (
          <span className="text-muted">No tags</span>
        ) : (
          <ul className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
            {list.map((tag) => (
              <li
                key={tag}
                className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-strong px-2 py-0.5 text-xs text-fg"
              >
                {tag}
                {tooMany && (
                  <button
                    type="button"
                    aria-label={`Remove tag ${tag}`}
                    onClick={() => onChange(list.filter((t) => t !== tag))}
                    className="rounded-full text-muted hover:text-fg"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </td>
    </tr>
  );
}

export function MergeIdentities({ kept, removed }: { kept: ListedCustomer; removed: ListedCustomer }) {
  return (
    <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 px-4 text-[13px] [overflow-wrap:anywhere]">
      <dt className="text-muted">Keep</dt>
      <dd className="text-right text-sm">{customerLabel(kept)}</dd>
      <dt className="text-muted">Merge from</dt>
      <dd className="text-right text-sm">{customerLabel(removed)}</dd>
    </dl>
  );
}
