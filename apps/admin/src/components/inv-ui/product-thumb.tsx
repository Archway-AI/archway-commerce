import Link from "next/link";
import { ImageIcon } from "lucide-react";
import { mediaPreviewUrl } from "../../lib/media-list.ts";

export function ProductThumb({ url, size = 32, alt = "", showPlaceholderIcon = true }: {
  url: string | null;
  size?: number;
  alt?: string;
  showPlaceholderIcon?: boolean;
}) {
  const src = url ? mediaPreviewUrl(url) : null;
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-sm)] border border-line bg-surface-strong text-dim"
      style={{ width: size, height: size }}
      aria-hidden={!src && !showPlaceholderIcon ? true : undefined}
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={alt} className="size-full object-cover" />
      ) : showPlaceholderIcon ? (
        <ImageIcon className="size-4" aria-hidden />
      ) : null}
    </span>
  );
}

/** Show the variant beside the product title unless it is the default variant. */
export function ProductCell({
  url,
  title,
  variant,
  sku,
  href,
}: {
  url: string | null;
  title: string;
  variant?: string | null;
  sku?: string | null;
  href?: string | undefined;
}) {
  const name = href ? (
    <Link href={href} className="font-medium text-fg hover:underline">
      {title}
    </Link>
  ) : (
    <span className="font-medium text-fg">{title}</span>
  );
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ProductThumb url={url} />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {name}
          {variant ? <span className="rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-xs text-muted">{variant}</span> : null}
        </div>
        {sku ? <p className="text-xs text-muted">SKU: {sku}</p> : null}
      </div>
    </div>
  );
}
