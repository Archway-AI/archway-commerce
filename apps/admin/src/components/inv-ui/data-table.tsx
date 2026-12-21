import type { ReactNode } from "react";

export type Column<T> = {
  key: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  align?: "right" | undefined;
  /** Extra classes for the header and cells, e.g. "hidden md:table-cell" to drop the column on a phone. */
  className?: string | undefined;
  width?: string | undefined;
};

/** Dense IndexTable: ~36px rows, small muted headers, no outer title. The caller supplies the toolbar row above it. */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  empty,
  label,
}: {
  columns: Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  empty?: ReactNode;
  label: string;
}) {
  if (rows.length === 0 && empty) return <div className="px-4 py-10 text-center">{empty}</div>;
  return (
    <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
      <table aria-label={label} className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-line bg-surface-strong/50 text-xs font-medium text-muted">
            {columns.map((c) => (
              <th key={c.key} scope="col" style={c.width ? { width: c.width } : undefined} className={`px-3 py-2 ${c.align === "right" ? "text-right" : ""} ${c.className ?? ""}`}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row) => (
            <tr key={rowKey(row)} className="hover:bg-hover/60">
              {columns.map((c) => (
                <td key={c.key} className={`px-3 py-1.5 align-middle ${c.align === "right" ? "text-right tabular-nums" : ""} ${c.className ?? ""}`}>
                  {c.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
