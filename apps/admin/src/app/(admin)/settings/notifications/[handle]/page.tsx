import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { EmptyState } from "../../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type {
  NotificationDetailResponse,
  NotificationPreviewResponse,
} from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { NotificationEditor } from "./notification-editor.tsx";

export const metadata: Metadata = { title: "Edit notification · Settings" };
export const dynamic = "force-dynamic";

const BACK = { href: "/settings/notifications/templates", label: "Email templates" };

export default async function NotificationDetailPage({
  params,
}: {
  params: Promise<{ handle: string }>;
}) {
  const session = await requireServerSession();
  const { handle } = await params;

  if (session.principal.role === "agent") {
    return (
      <SettingsFrame title="Notification template" subtitle="Notification settings are restricted to owners and staff." back={BACK}>
        <div role="alert" className="banner banner-warn">
          Agent credentials cannot edit notification templates. Sign in with an owner or staff key.
        </div>
      </SettingsFrame>
    );
  }

  const [detailRes, previewRes] = await Promise.all([
    engineOrgFetch<NotificationDetailResponse>(session, `/notifications/${encodeURIComponent(handle)}`),
    engineOrgFetch<NotificationPreviewResponse>(session, `/notifications/${encodeURIComponent(handle)}/preview`, {
      method: "POST",
      body: {},
    }),
  ]);

  if (!detailRes.ok) {
    if (detailRes.status === 404) notFound();
    return (
      <SettingsFrame title="Notification template" back={BACK}>
        <EmptyState
          title="Notification could not be loaded"
          description={detailRes.error || "Check your connection and try again."}
        />
      </SettingsFrame>
    );
  }

  return (
    <NotificationEditor
      initialDetail={detailRes.data}
      initialPreview={previewRes.ok ? previewRes.data : null}
    />
  );
}
