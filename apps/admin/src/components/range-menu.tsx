"use client";

import { useRouter } from "next/navigation";
import { SelectField } from "@archwayai/ui/ui";

export function RangeMenu({
  range,
  ranges,
  basePath,
  params,
}: {
  range: string;
  ranges: readonly { key: string; label: string }[];
  basePath: string;
  params: Record<string, string>;
}) {
  const hrefFor = (key: string) => {
    const q = new URLSearchParams(params);
    q.set("range", key);
    q.delete("cursor");
    return `${basePath}?${q.toString()}`;
  };
  const router = useRouter();
  return <SelectField aria-label="Date range" value={range}
    options={ranges.map(r => ({ value: r.key, label: r.label }))}
    onValueChange={value => router.push(hrefFor(value))} className="!w-auto border-[var(--ds-edge)]" />;
}
