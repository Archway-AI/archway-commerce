import { Page } from "../../../components/page.tsx";
import { IndexTableSkeleton } from "../../../components/index-table-skeleton.tsx";

export default function Loading() {
  return (
    <Page title="Orders" primary={{ label: "Create order", action: "cm.draft_order.create", href: "/drafts/new" }}>
      <div className="[&_[role=status]>div:nth-of-type(3n+1)_span:nth-child(2)]:w-[min(11rem,60%)] [&_[role=status]>div:nth-of-type(3n)_span:nth-child(2)]:w-[min(19rem,95%)]">
        <IndexTableSkeleton />
      </div>
    </Page>
  );
}
