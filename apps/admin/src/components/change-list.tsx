export type FieldChange = { record: string; field: string; before: string; after: string };

export function ChangeList({ changes }: { changes: FieldChange[] }) {
  if (!changes.length) return null;
  return (
    <ul aria-label="Changes" className="max-h-56 max-w-2xl divide-y divide-line overflow-auto text-sm [overflow-wrap:anywhere]">
      {changes.map(({ record, field, before, after }, index) => (
        <li key={index} className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3 py-2">
          <span className="font-medium">{record} · {field}</span>
          <del className="text-muted"><span className="sr-only">Before </span>{before || "Empty"}</del>
          <ins className="no-underline"><span aria-hidden>→ </span><span className="sr-only">After </span>{after || "Empty"}</ins>
        </li>
      ))}
    </ul>
  );
}
