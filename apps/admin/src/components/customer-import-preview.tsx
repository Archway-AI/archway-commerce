import type { CustomerCsvResult } from "../lib/csv-import.ts";

export function CustomerImportPreview({ result }: { result: CustomerCsvResult }) {
  const { columns, items } = result;
  if (!columns) return null;

  return (
    <>
      <dl aria-label="Detected CSV columns" className="grid gap-2 max-sm:[&_div]:flex max-sm:[&_div]:flex-wrap max-sm:[&_div]:justify-between max-sm:[&_div]:gap-x-2 sm:grid-cols-3 [&_dt]:font-medium [&_dd]:text-muted">
        <div><dt>Email</dt><dd>{columns.email ?? "Missing"}</dd></div>
        <div><dt>First name</dt><dd>{columns.firstName ?? "Not mapped"}</dd></div>
        <div><dt>Last name</dt><dd>{columns.lastName ?? "Not mapped"}</dd></div>
      </dl>
      {items.length > 0 && (
        <div className="min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-sm)] border border-line">
          <table className="w-full border-collapse text-left text-[13px] max-sm:block [&_th]:font-medium sm:[&_th]:px-2 sm:[&_td]:px-2 sm:[&_td]:py-2">
            <caption className="px-2 py-1.5 text-left text-muted max-sm:block">
              {items.length > 5 ? "First 5 valid rows" : "Valid rows"} · Row numbers refer to the original CSV
            </caption>
            <thead className="max-sm:sr-only">
              <tr className="border-b border-line whitespace-nowrap text-muted [&_th]:py-1.5">
                <th scope="col">Row</th>
                <th scope="col">Email</th>
                <th scope="col">Name</th>
                <th scope="col">Marketing</th>
                <th scope="col" className="text-right">Tags</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line max-sm:block max-sm:border-t max-sm:border-line">
              {items.slice(0, 5).map((customer) => (
                <tr key={customer.rowNumber} className="max-sm:grid max-sm:gap-y-0.5 max-sm:p-2">
                  <th scope="row" className="tabular-nums"><span aria-hidden className="sm:hidden">Row </span>{customer.rowNumber}</th>
                  <td className="min-w-0 wrap-anywhere">{customer.email}</td>
                  <td className="min-w-0 wrap-anywhere">{customer.body.firstName || customer.body.lastName ? customer.displayName : "—"}</td>
                  <td className="sm:min-w-28">
                    <span aria-hidden className="text-muted sm:hidden">Marketing · </span>
                    {customer.marketingState === "SUBSCRIBED" ? "Subscribed"
                      : customer.marketingState === "UNSUBSCRIBED" ? "Unsubscribed"
                      : customer.marketingState === "NOT_SUBSCRIBED" ? "Not subscribed"
                      : "Not provided"}
                  </td>
                  <td className="tabular-nums sm:text-right">
                    <span aria-hidden className="text-muted sm:hidden">Tags · </span>
                    {customer.tagsCount}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
