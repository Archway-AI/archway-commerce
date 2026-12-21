import Link from "next/link";
import { SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { pageSize, type AcceptancePage } from "./routing.ts";

function pageLink(offset: number) {
  return `/settings/payments?offset=${offset}#acceptance`;
}

export function Acceptance({ rows, nextOffset, offset }: AcceptancePage & { offset: number }) {
  return (
    <SectionCard id="acceptance" title="Acceptance telemetry" description="Daily authorization rates and effective fees by merchant account. A dash means the rate is unavailable.">
      {rows.length ? (
        <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
          <table className="w-full text-left text-xs tabular-nums">
            <thead>
              <tr>
                <th className="pr-3">Day (UTC)</th>
                <th>Merchant account</th>
                <th>Currency</th>
                <th className="text-right">Sales / attempts</th>
                <th className="text-right">Auth rate</th>
                <th className="text-right">Fee (bps)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={[row.day, row.paymentProvider, row.merchantAccountId, row.currency].join("/")} className="border-t border-line">
                  <td className="whitespace-nowrap pr-3">{row.day}</td>
                  <td className="py-2 pr-3">{row.paymentProvider}<div className="text-muted">{row.merchantAccountId ?? "Unassigned"}</div></td>
                  <td>{row.currency}</td>
                  <td className="text-right">{row.succeededSales} / {row.totalAttempts}</td>
                  <td className="text-right">{row.acceptanceRateBps == null ? "—" : `${(row.acceptanceRateBps / 100).toFixed(2)}%`}</td>
                  <td className="text-right">{row.effectiveFeeBps ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="text-sm text-muted">No payment activity to show.</p>}
      <div className="flex justify-end gap-2">
        {offset > 0 && <Link className={secondaryButton} href={pageLink(Math.max(0, offset - pageSize))}>Previous</Link>}
        {nextOffset != null && <Link className={secondaryButton} href={pageLink(nextOffset)}>Next</Link>}
      </div>
    </SectionCard>
  );
}
