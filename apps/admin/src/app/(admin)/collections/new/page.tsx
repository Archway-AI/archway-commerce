import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { safeCollectionsReturnHref } from "../../../../lib/collections-nav.ts";
import { flat } from "../../../../lib/list-page.tsx";
import { CollectionForm } from "./collection-form.tsx";

export const metadata: Metadata = { title: "Create collection" };

export default async function NewCollectionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = flat(await searchParams);
  const backHref = safeCollectionsReturnHref(params.returnTo);
  return (
    <Page title="Create collection" breadcrumb={[{ label: "Collections", href: backHref }]}>
      <CollectionForm returnTo={backHref} />
    </Page>
  );
}
