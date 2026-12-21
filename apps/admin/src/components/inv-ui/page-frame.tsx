import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Page } from "../page.tsx";

/**
 * The inventory screens' header props, rendered by the admin's one page shell (components/page.tsx): list pages show icon and name, detail pages
 * (`back` given) show the back arrow, the parent's name and "/ item". There is no second header.
 */
export function PageFrame({
  title,
  icon,
  back,
  badges,
  context,
  subtitle,
  actions,
  children,
}: {
  title: string;
  icon?: LucideIcon | undefined;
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
      icon={icon}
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
