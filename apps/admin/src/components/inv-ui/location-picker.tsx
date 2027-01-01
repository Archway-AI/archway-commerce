"use client";

import { MapPin } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { requestLeave } from "../save-bar.tsx";
import { NativeSelect } from "../ui/native-select.tsx";

/** The "All locations" chip in the header: choosing one sets ?location= and clears the page cursor. */
export function LocationPicker({
  locations,
  value,
  allLabel = "All locations",
  protectEdits = false,
}: {
  locations: { id: string; name: string }[];
  value: string;
  allLabel?: string;
  protectEdits?: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  function choose(next: string) {
    const q = new URLSearchParams(params.toString());
    if (next) q.set("location", next);
    else q.delete("location");
    q.delete("after");
    if (protectEdits) q.delete("back");
    const qs = q.toString();
    const navigate = () => router.push(qs ? `${pathname}?${qs}` : pathname);
    if (protectEdits) requestLeave(navigate);
    else navigate();
  }

  return (
    <label className="relative inline-flex items-center">
      <MapPin className="pointer-events-none absolute left-2 size-3.5 text-muted" aria-hidden />
      <NativeSelect
        aria-label="Location"
        value={value}
        onChange={(e) => choose(e.target.value)}
        className="rounded-[var(--radius-sm)] border border-line-strong bg-surface py-1 pl-7 pr-7 text-sm font-medium text-fg hover:bg-hover"
      >
        <option value="">{allLabel}</option>
        {locations.map((l) => (
          <option key={l.id} value={l.id}>
            {l.name}
          </option>
        ))}
      </NativeSelect>
    </label>
  );
}
