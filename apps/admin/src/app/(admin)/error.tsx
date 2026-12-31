"use client";

import { startTransition } from "react";
import { FramePage } from "../../components/frame-page.tsx";
import { usePathname, useRouter } from "next/navigation";
import { TriangleAlert } from "lucide-react";
import { EmptyState } from "@archwayai/ui/ui";

export default function LoadError({ reset }: { reset: () => void }) {
  const router = useRouter();
  const pathname = usePathname();
  return (
    <>
      {pathname === "/orders" && <FramePage title="Orders" hideTabs />}
      <EmptyState className="[&_p]:text-sm!" icon={<TriangleAlert aria-hidden />} role="alert" title="Could not load this page" description="Try loading the page again." primaryLabel="Try again" onPrimary={() => startTransition(() => { router.refresh(); reset(); })} />
    </>
  );
}
