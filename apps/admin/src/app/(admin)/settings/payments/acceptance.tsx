"use client";

import { Disclosure, SidePanel } from "@archwayai/ui/ui";
import Link from "next/link";
import { relativeDate } from "../../../../lib/relative.ts";
import { useState } from "react";
import { SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { pageSize, providerLabel, type AcceptancePage, type RoutingSettings } from "./routing.ts";

function pageLink(offset: number) {
  return `/settings/payments?offset=${offset}#acceptance`;
}

function rate(bps: number | null) {
  return bps == null ? "—" : `${(bps / 100).toFixed(2)}%`;
}

export function Acceptance({ rows, nextOffset, offset, targets = [] }: AcceptancePage & { offset: number; targets?: RoutingSettings["targets"] }) {
  return (
    <div className="space-y-4">
      {rows.length ? rows.map(row => {
        const target = targets.find(t => t.merchantAccountId === row.merchantAccountId && t.paymentProvider === row.paymentProvider);
        const provider = providerLabel(row.paymentProvider);
        const title = target && target.name !== provider ? `${provider} · ${target.name}` : provider;
        return (
          <SectionCard key={[row.day, row.paymentProvider, row.merchantAccountId, row.currency].join("/")} title={title}>
            <dl className="grid grid-cols-[1fr_auto] gap-2.5 text-[13px] tabular-nums [&>dt]:text-muted [&>dd]:text-right">
              <dt>Date</dt><dd><time dateTime={row.day}>{relativeDate(row.day)}</time></dd>
              <dt>Payments</dt><dd>{row.succeededSales} of {row.totalAttempts}</dd>
              <dt>Acceptance</dt><dd>{rate(row.acceptanceRateBps)}</dd>
              <dt>Fee rate</dt><dd>{rate(row.effectiveFeeBps)}</dd>
            </dl>
          </SectionCard>
        );
      }) : <p className="text-sm text-muted">No payment activity to show.</p>}
      {rows.length > 0 && (
        <Disclosure summary="For developers">
          <p className="text-xs text-muted">Daily authorization and effective fee rates in basis points, by merchant account.</p>
          {rows.map(row => (
            <p className="mt-2 break-words text-xs" key={[row.day, row.paymentProvider, row.merchantAccountId, row.currency].join("/")}>
              {row.day} UTC · {row.paymentProvider} · {row.merchantAccountId ?? "Unassigned"} · {row.currency} · Acceptance {row.acceptanceRateBps ?? "Not known"} · Fee {row.effectiveFeeBps ?? "Not known"}
            </p>
          ))}
        </Disclosure>
      )}
      <div className="flex justify-end gap-2">
        {offset > 0 && <Link className={secondaryButton} href={pageLink(Math.max(0, offset - pageSize))}>Previous</Link>}
        {nextOffset != null && <Link className={secondaryButton} href={pageLink(nextOffset)}>Next</Link>}
      </div>
    </div>
  );
}

export function AcceptancePanel({ children, paged }: { children: React.ReactNode; paged: boolean }) {
  const [open, setOpen] = useState(paged);
  return (
    <>
      <button id="acceptance" type="button" className={secondaryButton} onClick={() => setOpen(true)}>Payment acceptance</button>
      {open && <SidePanel title="Payment acceptance" onClose={() => setOpen(false)}
        footer={<button className={secondaryButton} onClick={() => setOpen(false)}>Done</button>}>
        {children}
      </SidePanel>}
    </>
  );
}
