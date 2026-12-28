import type { Metadata } from "next";
import { ApprovalReview } from "./approval-review.tsx";

export const metadata: Metadata = { title: "Approval detail" };
export const dynamic = "force-dynamic";

export default async function ApprovalDetailPage({ params }: { params: Promise<{ id: string }> }) {
  return ApprovalReview({ id: (await params).id });
}
