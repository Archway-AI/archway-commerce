import { useState, type CSSProperties, type ReactNode } from "react";
import { BookOpen, Gift, Heart, ImageIcon, Lock, ShieldCheck, ShoppingBag, Sparkles, Star, Truck } from "lucide-react";
import type { LegacyCheckoutTheme } from "../../../../../lib/settings-types.ts";
import type { CheckoutBlock, Content, Slot } from "./checkout-blocks.ts";
import type { MarketPreviewContext } from "./market-preview.ts";
import { color, inkOn, STACKS, type Values } from "./theme-model.ts";

export type PreviewPage = "Checkout" | "Thank you" | "Order status" | "Email";
const icons = { book: BookOpen, "shield-check": ShieldCheck, truck: Truck, sparkles: Sparkles, star: Star, lock: Lock, gift: Gift, heart: Heart };

function BlockPreview({ block, approved }: { block: Content; approved: Set<string> }) {
  switch (block.type) {
    case "control_holdout": return null;
    case "rating_banner": {
      const bg = color(block.backgroundColor, "#164E45");
      const end = color(block.backgroundEndColor ?? "", "");
      const stars = color(block.starColor, "#FBBF24");
      return (
        <div className="flex flex-wrap items-center justify-center gap-1 rounded-full border px-2 py-1.5 text-center"
          style={{ background: end ? `linear-gradient(115deg,${bg},${end})` : bg, color: color(block.textColor ?? "", inkOn(bg)), borderColor: color(block.borderColor ?? "", bg) }}>
          <strong>{block.score}</strong>
          <span className="flex gap-px" aria-hidden>{Array.from({ length: 5 }, (_, i) => (
            <span key={i} style={block.starStyle === "stars" ? { color: stars } : { backgroundColor: stars, color: "#FFFFFF", paddingInline: 2 }}>★</span>
          ))}</span>
          <span>{block.label || "Rating label"}</span>
        </div>
      );
    }
    case "trust_grid":
      return (
        <ul className={`grid gap-2 ${block.columns === 2 ? "@min-[25rem]/preview:grid-cols-2" : ""}`}>
          {block.items.map(({ icon, title, subtitle }, i) => {
            const Icon = typeof icon === "string" ? icons[icon] : ImageIcon;
            return (
              <li key={i} className="flex min-w-0 items-start gap-1.5">
                {typeof icon !== "string" && approved.has(icon.url) ? (
                  // eslint-disable-next-line @next/next/no-img-element -- Only the previously saved store icon may load.
                  <img src={icon.url} alt={icon.alt} className="size-4 shrink-0" referrerPolicy="no-referrer" />
                ) : <Icon size={16} aria-hidden className="shrink-0" />}
                <div className="text-[13px]" style={{ color: "var(--preview-muted)" }}><span>{title || "Highlight"}</span>{subtitle && <p style={{ color: "var(--preview-muted)" }}>{subtitle}</p>}</div>
              </li>
            );
          })}
        </ul>
      );
    case "upsell_offer":
      return <div className="space-y-1 rounded border p-2"><strong>{block.heading || "Product offer"}</strong><p>Available products and current prices appear at checkout.</p><span>{block.ctaLabel}</span></div>;
    case "sms_opt_in":
      return <div className="space-y-1 rounded border p-2"><strong>{block.heading || "SMS sign-up"}</strong><p>{block.placeholder}</p><p>☐ {block.consentCopy}</p><span>{block.ctaLabel}</span></div>;
    case "support_launcher":
      return <span className="rounded-full border px-3 py-1">{block.label}</span>;
    case "quote_card":
      return (
        <figure className="border p-2" style={{ borderColor: "var(--preview-line)", borderRadius: "var(--preview-radius)" }}>
          <blockquote className="italic">{block.quote || "Quote"}</blockquote>
          <figcaption style={{ color: "var(--preview-muted)" }}>{block.attribution}</figcaption>
        </figure>
      );
    case "callout_banner": {
      const tone = { info: "var(--preview-accent)", warning: "#C58A27", neutral: "var(--preview-line)", success: "#31916A" };
      return (
        <aside className="border p-2" style={{ borderColor: "var(--preview-line)", borderLeft: `3px solid ${tone[block.tone]}`, borderRadius: "var(--preview-radius)" }}>
          <strong className="font-medium">{block.title || "Title"}</strong><p style={{ color: "var(--preview-muted)" }}>{block.body}</p>
        </aside>
      );
    }
  }
}

function Discount({ field, secondary, border, accent }: { field: CSSProperties; secondary: string; border: string; accent: string }) {
  const [code, setCode] = useState("");
  const [applied, setApplied] = useState(false);
  const active = Boolean(code.trim());
  const fill = active ? accent : secondary;
  return (
    <div className="flex min-w-0 flex-wrap gap-1.5">
      <input aria-label="Preview discount code" value={code} onChange={(e) => { setCode(e.target.value); setApplied(false); }} placeholder="Discount code"
        className="min-w-0 flex-[1_1_7.5rem] px-2 py-1.5 placeholder:text-[var(--preview-muted)]" style={field} />
      <button type="button" disabled={!active} onClick={() => setApplied(true)} title="Preview only" className="border px-2 text-[13px] font-medium"
        style={{ backgroundColor: fill, color: inkOn(fill), borderColor: active ? accent : border, borderRadius: field.borderRadius }}>Apply</button>
      {applied && <span role="status" className="w-full">Preview only. No discount applied.</span>}
    </div>
  );
}

export function Preview({ v, shopName, blocks = [], savedBlocks = [], savedLogo = null, page = "Checkout", variants = {}, showError = false, marketPreview = null }: {
  v: Record<keyof LegacyCheckoutTheme, string> & Partial<Values>; shopName: string; blocks?: CheckoutBlock[];
  showError?: boolean; savedBlocks?: CheckoutBlock[]; savedLogo?: string | null; page?: PreviewPage; variants?: Record<string, number>;
  marketPreview?: MarketPreviewContext | null;
}) {
  const approved = new Set<string>();
  for (const block of savedBlocks) {
    if ("source" in block) continue;
    const contents = "variants" in block ? block.variants.map((variant) => variant.block) : [block];
    for (const content of contents) {
      if (content.type !== "trust_grid") continue;
      for (const { icon } of content.items) if (typeof icon !== "string" && /^https:\/\//.test(icon.url)) approved.add(icon.url);
    }
  }
  const slot = (name: Slot): ReactNode => blocks.map((block) => {
    if (!block.enabled || block.slot !== name) return null;
    if ("source" in block) return (
      <div key={block.id}>
        <p>App content appears for shoppers. Preview shows the fallback only.</p>
        {block.fallbackBlock && <BlockPreview block={block.fallbackBlock} approved={approved} />}
      </div>
    );
    const content = "variants" in block ? (block.variants[variants[block.id] ?? 0] ?? block.variants[0])?.block : block;
    return content ? <BlockPreview key={block.id} block={content} approved={approved} /> : null;
  });
  const radius = `${Math.min(16, Math.max(0, Number(v.borderRadiusPx) || 0))}px`;
  const font = Object.hasOwn(STACKS, v.fontFamily) ? STACKS[v.fontFamily] : STACKS.system;
  const accent = color(v.accentColor, "#1D4B3C");
  const bg = color(v.backgroundColor, "#FFFFFF");
  const muted = color(v.mutedTextColor ?? "", "#5C6460");
  const link = color(v.linkColor ?? "", accent);
  const border = color(v.inputBorderColor ?? "", "#D4D8D5");
  const field = {
    borderRadius: radius, border: `1px solid ${border}`,
    backgroundColor: v.inputTransparent === "true" ? "transparent" : color(v.inputBackgroundColor ?? "", "#FFFFFF"),
  };
  const inline = page !== "Email" && v.headerLayout === "inline";
  const logoHeight = Math.min(80, Math.max(20, Number(v.logoMaxHeightPx) || 40));
  const logoWidth = v.logoWidthPx ? Math.min(300, Math.max(40, Number(v.logoWidthPx) || 40)) : "auto";
  const header = (
    <div className="relative flex min-h-10 items-center gap-2 px-3 py-2 text-[15px] font-semibold"
      style={{ backgroundColor: inline ? bg : color(v.headerBackgroundColor, "#FFFFFF"),
        color: inline ? "inherit" : color(v.headerTextColor, "#1B1F1D"), justifyContent: v.logoAlignment === "center" ? "center" : "start" }}>
      <div className="max-w-[66%]">
        {v.logoUrl && v.logoUrl === savedLogo && /^https:\/\//.test(v.logoUrl) ? (
          // eslint-disable-next-line @next/next/no-img-element -- A saved shop logo is not a local asset.
          <img src={v.logoUrl} alt={shopName} referrerPolicy="no-referrer" style={{ maxHeight: logoHeight, width: logoWidth, objectFit: "contain" }} />
        ) : shopName}
      </div>
      {page === "Checkout" && v.cartLinkStyle !== "hidden" && (
        <span className="absolute right-3 text-xs" style={{ color: inline ? link : "inherit" }}>
          {v.cartLinkStyle === "icon" ? <ShoppingBag size={15} aria-label="Cart" /> : "Cart"}
        </span>
      )}
    </div>
  );
  const panel = color(v.summaryPanelColor, "#F4F6F4");
  const previewStyle = {
    colorScheme: v.colorScheme === "dark" ? "dark" : "light", fontFamily: font, backgroundColor: bg, color: color(v.textColor ?? "", "#1B1F1D"),
    "--preview-line": border, "--preview-muted": muted, "--preview-accent": accent, "--preview-radius": radius,
    "--preview-hover": color(v.accentHoverColor, accent),
  } as CSSProperties;
  return (
    <div role="region" aria-label={`${page} preview`} className="@container/preview overflow-clip rounded-[var(--radius-md)] border border-line text-sm leading-snug wrap-anywhere" style={previewStyle}>
      {!inline && header}
      {page === "Email" ? (
        <div className="space-y-3 p-4">
          <p style={{ color: muted }}>{v.emailHeaderNote}</p>
          <strong className="block text-base">Thank you for your order</strong>
          <span style={{ color: accent }}>View your order</span>
          <p style={{ color: muted }}>{v.emailFooterNote}</p>
        </div>
      ) : (
        <div className="grid @min-[25rem]/preview:grid-cols-[1.55fr_1fr]">
          <div className="min-w-0 space-y-4 p-5">
            {inline && header}
            {page === "Checkout" ? (
              <>
                {slot("before_express_checkout")}
                <div style={field} className="p-3 text-center text-[13px] font-medium">Express checkout</div>
                <div className="space-y-1.5">
                  <strong className="text-[15px] font-semibold">Contact</strong>
                  <div style={field} className="px-2 py-1.5 text-[var(--preview-muted)]">Email</div>
                  {showError && <p style={{ color: color(v.errorColor ?? "", "#B91C1C") }}>Enter a valid email</p>}
                </div>
                <div className="space-y-1.5">
                  <strong className="text-[15px] font-semibold">Delivery</strong>
                  <div style={field} className="px-2 py-1">{marketPreview?.countryName ?? "United States"}</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    <div style={field} className="p-1.5 text-[var(--preview-muted)]">First name</div><div style={field} className="p-1.5 text-[var(--preview-muted)]">Last name</div>
                  </div>
                  <div className="p-1.5 text-[var(--preview-muted)]" style={field}>Address</div>
                </div>
                {slot("before_pay_button")}
                <div className="bg-[var(--preview-accent)] p-2.5 text-center text-[13px] font-medium hover:bg-[var(--preview-hover)]"
                  style={{ color: inkOn(accent), borderRadius: radius }}>Pay now</div>
                <p className="text-[13px]" style={{ color: link }}>{v.compactPolicyLinks === "true" ? "Terms and policies" : "Privacy policy · Terms of service"}</p>
              </>
            ) : (
              <>
                <strong className="block text-sm">{page === "Thank you" ? "Your order is confirmed" : "Order status"}</strong>
                <div className="space-y-2 p-3" style={field}><strong>Order details</strong><p>Delivery address</p><p>Payment method</p></div>
                {slot(page === "Thank you" ? "thank_you_after_details" : "order_status_after_details")}
              </>
            )}
          </div>
          <div className="order-first min-w-0 border-b p-3 @min-[25rem]/preview:order-last @min-[25rem]/preview:border-b-0 @min-[25rem]/preview:border-l"
            style={{ backgroundColor: panel, borderColor: border }}>
            <div className="sticky top-3 space-y-3">
              <div className="flex items-center gap-2">
                <span className="grid size-8 place-items-center" style={field}><ShoppingBag size={15} aria-hidden /></span>
                <span className="font-medium">Sample item<span className="block text-[13px] font-normal" style={{ color: muted }}>1</span></span>
              </div>
              {page === "Checkout" && (
                <Discount field={field} accent={accent} secondary={color(v.secondaryButtonColor ?? "", "#FFFFFF")}
                  border={color(v.secondaryButtonBorderColor ?? "", border)} />
              )}
              <div className="space-y-2 border-t pt-3" style={{ borderColor: border }}>
                <div className="flex justify-between text-[13px] tabular-nums" style={{ color: muted }}><span>Subtotal</span><span>{marketPreview?.formattedPrice ?? "$24.00"}</span></div>
                <div className="flex justify-between text-[13px]" style={{ color: muted }}><span>Shipping</span><span>—</span></div>
                <div className="flex justify-between font-medium tabular-nums"><span>Total</span><span>{marketPreview?.formattedPrice ?? "$24.00"}</span></div>
                {marketPreview?.taxNote && (
                  <p className="text-[10px]" style={{ color: muted }}>{marketPreview.taxNote}</p>
                )}
              </div>
              {page === "Checkout" && slot("after_order_summary")}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
