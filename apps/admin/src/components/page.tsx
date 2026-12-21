import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, type LucideIcon } from "lucide-react";
import { PageMoreMenu } from "./page-more-menu.tsx";

export type Crumb = { label: string; href?: string | undefined };

/** A link-style action. `action` is the governed or analytics name, written to data-archway-action. */
export type PageAction = {
  label: string;
  action: string;
  href: string;
  disabled?: boolean | undefined;
  tone?: "danger" | undefined;
};

export const BUTTON_PRIMARY =
  "inline-flex items-center min-h-8 gap-1.5 rounded-[var(--radius-sm)] bg-primary px-3 py-1 text-[13px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50";
export const BUTTON_SECONDARY =
  "inline-flex items-center min-h-8 gap-1.5 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50";

export type PageProps = {
  /** List pages: the page name beside its icon. Detail pages: the item's name, after "Parent /" in the header. */
  title: string;
  /** Detail pages: the parent list, shown as a back arrow and its name. Giving it makes this a detail page. */
  breadcrumb?: readonly Crumb[] | undefined;
  /** List pages: the icon before the name (lucide). */
  icon?: LucideIcon | undefined;
  /** A picker beside the name, like "All locations". */
  context?: ReactNode | undefined;
  /** Detail pages whose big title sits in the content (orders: "#1001" with badges). The header then shows only the back arrow and the parent. */
  titleInContent?: boolean | undefined;
  /** Status badges beside the title. */
  badges?: ReactNode | undefined;
  subtitle?: string | undefined;
  /** The one dark button. */
  primary?: PageAction | ReactNode | undefined;
  /** Light buttons beside it. */
  secondary?: readonly (PageAction | ReactNode)[] | undefined;
  /** The "More actions" menu. */
  more?: readonly PageAction[] | undefined;
  /** Previous and next record on detail pages. A missing href renders the arrow disabled. */
  prevHref?: string | undefined;
  nextHref?: string | undefined;
  children?: ReactNode | undefined;
};

function isAction(x: unknown): x is PageAction {
  return typeof x === "object" && x !== null && "action" in x && "href" in x && "label" in x;
}

function ActionLink({ a, className }: { a: PageAction; className: string }) {
  if (a.disabled) {
    return (
      <span aria-disabled="true" data-archway-action={a.action} className={`${className} cursor-not-allowed opacity-50`}>
        {a.label}
      </span>
    );
  }
  // A file download is a plain link (the router must not render it as a page), and so is a #hash that opens a dialog: only a real hash
  // navigation fires hashchange, which the dialogs listen for.
  if (a.href.startsWith("/api/") || a.href.startsWith("#") || a.href.includes("#")) {
    return (
      <a href={a.href} {...(a.href.startsWith("/api/") ? { download: true } : {})} data-archway-action={a.action} className={className}>
        {a.label}
      </a>
    );
  }
  return (
    <Link href={a.href} data-archway-action={a.action} className={className}>
      {a.label}
    </Link>
  );
}

/** The header button looks like plain text until hover. */
export const BUTTON_QUIET =
  "inline-flex items-center min-h-8 gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50";

function RecordArrow({ href, dir }: { href: string | undefined; dir: "prev" | "next" }) {
  const label = dir === "prev" ? "Previous record" : "Next record";
  const Icon = dir === "prev" ? ChevronUp : ChevronDown;
  const cls = "inline-flex size-7 items-center justify-center text-fg";
  if (!href) {
    return (
      <span aria-label={label} aria-disabled="true" className={`${cls} opacity-30`}>
        <Icon className="size-4" aria-hidden />
      </span>
    );
  }
  return (
    <Link href={href} aria-label={label} className={`${cls} rounded-[var(--radius-sm)] hover:bg-hover`}>
      <Icon className="size-4" aria-hidden />
    </Link>
  );
}

/**
 * List pages group the icon and name on the left and actions on the right.
 * Detail pages: a back arrow and the parent's name (then "/ item name"); Refund-style buttons, "More actions" and record arrows at the right.
 * There is no breadcrumb bar above it.
 */
export function Page({
  title,
  breadcrumb,
  icon: Icon,
  context,
  titleInContent,
  badges,
  subtitle,
  primary,
  secondary,
  more,
  prevHref,
  nextHref,
  children,
}: PageProps) {
  const hasRecordNav = prevHref !== undefined || nextHref !== undefined;
  const parent = breadcrumb?.at(-1);
  const detail = parent !== undefined;
  return (
    <div className={detail ? "mx-auto w-full min-w-0 max-w-[1000px]" : "min-w-0"}>
      <header className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {detail ? (
            <nav aria-label="Back" className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-fg">
              <Link href={parent.href ?? "/"} aria-label={`Back to ${parent.label}`} className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] hover:bg-hover">
                <ArrowLeft className="size-4" aria-hidden />
              </Link>
              <Link href={parent.href ?? "/"} className="hover:underline">{parent.label}</Link>
              {titleInContent ? null : (
                <>
                  <span className="text-dim" aria-hidden>/</span>
                  <h1 className="truncate text-[13px] font-semibold">{title}</h1>
                  {badges}
                </>
              )}
            </nav>
          ) : (
            <>
              {Icon && <Icon className="size-4 shrink-0 text-fg" aria-hidden />}
              <h1 className="text-[15px] font-semibold tracking-tight text-fg">{title}</h1>
              {context}
            </>
          )}
        </div>
        <div data-testid="page-actions" className="flex flex-wrap items-center justify-end gap-1.5">
          {secondary?.map((a, i) => (isAction(a) ? <ActionLink key={a.label} a={a} className={BUTTON_QUIET} /> : <span key={i}>{a}</span>))}
          {more && more.length > 0 && <PageMoreMenu items={more} />}
          {primary !== undefined && (isAction(primary) ? <ActionLink a={primary} className={BUTTON_PRIMARY} /> : primary)}
          {hasRecordNav && (
            <span className="ml-1 flex items-center">
              <RecordArrow href={prevHref} dir="prev" />
              <RecordArrow href={nextHref} dir="next" />
            </span>
          )}
        </div>
      </header>
      {detail && titleInContent && (
        <div className="mb-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold tracking-tight text-fg">{title}</h1>
            {badges}
          </div>
          {subtitle && <p className="mt-1 text-xs text-muted">{subtitle}</p>}
        </div>
      )}
      {!detail && subtitle && <p className="-mt-1 mb-3 text-xs text-muted">{subtitle}</p>}
      {children}
    </div>
  );
}
