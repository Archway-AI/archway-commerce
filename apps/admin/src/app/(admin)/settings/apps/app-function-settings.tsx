import { ExternalLink } from "lucide-react";
import { Card } from "../../../../components/ui.tsx";
import type { AppView } from "../../../../lib/engine-types.ts";

export function AppFunctionSettings({ app, owner }: { app: AppView; owner: boolean }) {
  if (!owner || !app.installation || !app.appUrl || !app.functionSettings?.length) return null;
  const base = URL.parse(app.appUrl);
  if (!base || base.username || base.password || base.hash) return null;
  const local = base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !local) return null;

  const inApp = (href: string) => {
    const url = URL.parse(href);
    return url && url.href === href && url.protocol === base.protocol && url.origin === base.origin && !url.username && !url.password;
  };
  const items = app.functionSettings.flatMap((fn) => {
    const links = fn.owners
      .filter(({ detailsUrl }) => inApp(detailsUrl))
      .map(({ id, title, detailsUrl }) => ({ id, label: `Edit ${title}`, href: detailsUrl }));
    if (fn.createUrl && inApp(fn.createUrl)) links.unshift({ id: "create", label: "Create new", href: fn.createUrl });
    if (!links.length) return [];
    return (
      <li key={fn.id} className="space-y-1 py-3 first:pt-0 last:pb-0">
        <h3 className="text-sm font-medium text-fg">{fn.title}</h3>
        {fn.description && <p className="text-[13px] text-muted">{fn.description}</p>}
        <ul className="flex flex-wrap gap-x-5">
          {links.map(({ id, label, href }) => (
            <li key={id} className="min-w-0">
              <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-8 max-sm:min-h-11 items-center gap-1 text-[13px] font-medium text-fg underline underline-offset-4">
                <span>{label}<span className="sr-only"> for {fn.title} (opens in a new tab)</span></span>
                <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
              </a>
            </li>
          ))}
        </ul>
      </li>
    );
  });
  if (!items.length) return null;

  return (
    <Card title="Function settings" description={`Links open ${base.host} in a new tab.`} className="[overflow-wrap:anywhere]">
      <ul className="divide-y divide-line">{items}</ul>
    </Card>
  );
}
