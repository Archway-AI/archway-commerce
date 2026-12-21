import Link from "next/link";
import { pageHrefs, type RawParams } from "../lib/index-query.ts";
import { BUTTON_SECONDARY } from "./page.tsx";

export function SettingsListPagination({ path, params, nextCursor }: { path: string; params: RawParams; nextCursor: string | null }) {
  const { prevHref, nextHref } = pageHrefs(path, params, nextCursor);
  if (!prevHref && !nextHref) return null;
  return (
    <nav aria-label="Pagination" className="flex justify-end gap-2">
      {prevHref && <Link className={BUTTON_SECONDARY} href={prevHref}>Previous page</Link>}
      {nextHref && <Link className={BUTTON_SECONDARY} href={nextHref}>Next page</Link>}
    </nav>
  );
}
