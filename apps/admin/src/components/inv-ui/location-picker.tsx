"use client";


import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { requestLeave } from "../save-bar.tsx";
import { SimpleSelect } from "../ui/select.tsx";

/** The "All locations" chip in the header: choosing one sets ?location= and clears the page cursor. */
export function LocationPicker({
  locations,
  value,
  allLabel = "All locations",
}: {
  locations: { id: string; name: string }[];
  value: string;
  allLabel?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  function choose(next: string) {
    const q = new URLSearchParams(params.toString());
    if (next) q.set("location", next);
    else q.delete("location");
    q.delete("after");
    const qs = q.toString();
    requestLeave(() => router.push(qs ? `${pathname}?${qs}` : pathname));
  }

  return (
    <label className="inline-flex items-center gap-2 text-sm text-muted">
      <SimpleSelect ariaLabel="Location" className="max-w-56 text-fg" value={value} onValueChange={choose}
        options={[{ value: "", label: value ? allLabel : `Location: ${allLabel}` }, ...locations.map(l => ({ value: l.id, label: l.id === value ? `Location: ${l.name}` : l.name }))]} />
    </label>
  );
}
