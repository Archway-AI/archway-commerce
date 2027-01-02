import Link from "next/link";

export type AppsView = "all" | "installed" | "uninstalled";

export const APPS_VIEWS: readonly { id: AppsView; label: string }[] = [
  { id: "all", label: "All" },
  { id: "installed", label: "Installed" },
  { id: "uninstalled", label: "Uninstalled" },
];

export function parseView(value: string | undefined): AppsView {
  return value === "installed" || value === "uninstalled" ? value : "all";
}

/** Filter the apps table by All, Installed or Uninstalled. */
export function AppsViewTabs({ active }: { active: AppsView }) {
  return (
    <nav aria-label="Apps view" className="flex flex-wrap gap-1">
      {APPS_VIEWS.map((view) => (
        <Link
          key={view.id}
          href={view.id === "all" ? "/settings/apps" : `/settings/apps?view=${view.id}`}
          aria-current={active === view.id ? "page" : undefined}
          className={`inline-flex items-center rounded-md px-3 py-1 text-[13px] max-sm:min-h-11 leading-5 ${active === view.id ? "bg-surface-strong font-medium text-fg" : "text-muted hover:text-fg"}`}
        >
          {view.label}
        </Link>
      ))}
    </nav>
  );
}

/** The one-line notice a person without the owner role sees above a screen they can read and not change. */
export function ReadOnlyNotice({ what }: { what: string }) {
  return (
    <div role="status" className="banner banner-info">
      <p className="font-medium text-fg">You can view {what}.</p>
      <p className="mt-0.5 text-xs text-muted">Only an owner can create, install, change or uninstall an app.</p>
    </div>
  );
}
