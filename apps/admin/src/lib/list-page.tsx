import Link from "next/link";
import type { ReactNode } from "react";

/** Search params as a flat string record (first value wins), the shape IndexTable and pageHrefs take. */
export function flat(sp: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sp)) {
    const one = Array.isArray(v) ? v[0] : v;
    if (one !== undefined) out[k] = one;
  }
  return out;
}

export function RowLink({ href, children, strong = true }: { href: string; children: ReactNode; strong?: boolean }) {
  return (
    <Link href={href} prefetch={false} className={`${strong ? "font-semibold" : "font-medium"} text-fg hover:underline`}>
      {children}
    </Link>
  );
}

export const dash = <span className="text-dim">—</span>;
