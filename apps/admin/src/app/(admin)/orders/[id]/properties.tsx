// Show nonblank properties and attributes as key-value pairs. Keys starting with "_" hold storefront metadata.
// Hide those keys from shoppers and collapse them for staff.
type Attribute = { key: string; value: string };

export function splitProperties(attributes: readonly Attribute[] | undefined): { visible: Attribute[]; internal: Attribute[] } {
  const all = attributes ?? [];
  return {
    visible: all.filter((a) => a.key !== "" && !a.key.startsWith("_") && a.value.trim() !== ""),
    internal: all.filter((a) => a.key.startsWith("_")),
  };
}

const Rows = ({ items, className }: { items: Attribute[]; className: string }) => (
  <dl className={className}>
    {items.map((a, i) => (
      <div key={`${a.key}-${i}`} className="flex flex-wrap gap-x-1">
        <dt className="font-medium text-fg">{a.key}:</dt>
        <dd className="min-w-0 break-all">{a.value}</dd>
      </div>
    ))}
  </dl>
);

export function Properties({ attributes }: { attributes: readonly Attribute[] | undefined }) {
  const { visible, internal } = splitProperties(attributes);
  return (
    <>
      {visible.length > 0 && <Rows items={visible} className="mt-1 space-y-0.5 text-xs text-muted" />}
      {internal.length > 0 && (
        <details className="mt-1 text-xs text-muted">
          <summary className="cursor-pointer select-none hover:text-fg">{`${internal.length} internal ${internal.length === 1 ? "property" : "properties"}`}</summary>
          <Rows items={internal} className="mt-1 space-y-0.5 border-l border-line pl-2 font-mono text-[11px]" />
        </details>
      )}
    </>
  );
}
