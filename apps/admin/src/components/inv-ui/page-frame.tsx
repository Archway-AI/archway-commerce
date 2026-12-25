import type { ReactNode } from "react";
import { Page } from "../page.tsx";

/** The inventory screens' header props, rendered by the admin's one page part (components/page.tsx). `back` makes it a detail page. */
export function PageFrame({
  title,
  back,
  badges,
  context,
  subtitle,
  actions,
  children,
}: {
  title: string;
  back?: { href: string; label: string } | undefined;
  badges?: ReactNode;
  context?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Page
      title={title}
      breadcrumb={back ? [{ label: back.label, href: back.href }] : undefined}
      badges={badges}
      context={context}
      primary={actions}
    >
      <div className="space-y-4">
        {subtitle && <div className="text-sm text-muted">{subtitle}</div>}
        {children}
      </div>
    </Page>
  );
}
