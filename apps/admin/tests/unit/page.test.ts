import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Page } from "../../src/components/page.tsx";
import { neighbours } from "../../src/lib/format.ts";

const html = (props: Parameters<typeof Page>[0]) => renderToStaticMarkup(createElement(Page, props));

describe("Page frame", () => {
  it("renders the dark primary action with its analytics name", () => {
    const out = html({ title: "Products", primary: { label: "Add product", action: "cm.catalog.create_product", href: "/products/new" } });
    expect(out).toContain("<h1");
    expect(out).toMatch(/<a[^>]*data-archway-action="cm\.catalog\.create_product"[^>]*>Add product<\/a>/);
    expect(out).toContain("bg-primary");
  });

  it("puts secondary actions and the More actions menu beside it, each with an action name", () => {
    const out = html({
      title: "Order #1001",
      secondary: [{ label: "Refund", action: "cm.orders.refund", href: "#refund" }],
      more: [{ label: "Cancel order", action: "cm.orders.cancel", href: "#cancel", tone: "danger" }],
    });
    expect(out).toContain('data-archway-action="cm.orders.refund"');
    expect(out).toContain("More actions");
    expect(out).toContain('aria-haspopup="menu"');
    expect(out).toContain('data-archway-menu-actions="cm.orders.cancel"');
  });

  it("shows a breadcrumb back link and previous/next arrows, disabled at the ends", () => {
    const out = html({
      title: "#1001",
      breadcrumb: [{ label: "Orders", href: "/orders" }],
      prevHref: undefined,
      nextHref: "/orders/1000",
    });
    expect(out).toContain('href="/orders"');
    expect(out).toMatch(/aria-label="Previous record"[^>]*aria-disabled="true"/);
    expect(out).toContain('href="/orders/1000"');
  });

  it("omits record arrows on pages that have no previous/next", () => {
    expect(html({ title: "Home" })).not.toContain("Previous record");
  });

  it("renders a disabled action as a non-link", () => {
    const out = html({ title: "Keys", primary: { label: "Mint key", action: "cm.keys.mint", href: "/x", disabled: true } });
    expect(out).toContain('aria-disabled="true"');
    expect(out).not.toContain('href="/x"');
  });
});

describe("neighbours", () => {
  it("returns the records either side and nulls at the ends", () => {
    const xs = ["a", "b", "c"];
    expect(neighbours(xs, (x) => x === "b")).toEqual({ prev: "a", next: "c" });
    expect(neighbours(xs, (x) => x === "a")).toEqual({ prev: null, next: "b" });
    expect(neighbours(xs, (x) => x === "z")).toEqual({ prev: null, next: null });
  });
});
