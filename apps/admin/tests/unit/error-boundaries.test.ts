import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/orders" }));

import AdminError from "../../src/app/(admin)/error.tsx";
import GlobalError from "../../src/app/global-error.tsx";

describe("Next.js error boundaries", () => {
  it("renders the (admin) error boundary with reset, Home link, optional digest, and no bare h1", () => {
    const reset = vi.fn();
    const withDigest = Object.assign(new Error("Boom"), { digest: "dig_12345" });
    const htmlWith = renderToStaticMarkup(createElement(AdminError, { error: withDigest, reset }));
    expect(htmlWith).toContain('role="alert"');
    expect(htmlWith).toContain("Something went wrong");
    expect(htmlWith).toContain("dig_12345");
    expect(htmlWith).toContain("Try again");
    expect(htmlWith).toContain('href="/"');
    expect(htmlWith).not.toMatch(/<h1[\s>]/);

    const htmlWithout = renderToStaticMarkup(createElement(AdminError, { error: new Error("Boom"), reset }));
    expect(htmlWithout).not.toContain('data-testid="error-digest"');
    expect(htmlWithout).toContain("Try again");
  });

  it("renders the root global-error boundary with Archway surface tokens, reset, Home link, and optional digest", () => {
    const reset = vi.fn();
    const withDigest = Object.assign(new Error("Fatal"), { digest: "global_987" });
    const htmlWith = renderToStaticMarkup(createElement(GlobalError, { error: withDigest, reset }));
    expect(htmlWith).toContain('data-ds-theme="archway"');
    expect(htmlWith).toContain('data-ds-surface="app"');
    expect(htmlWith).toContain('role="alert"');
    expect(htmlWith).toContain("Something went wrong");
    expect(htmlWith).toContain("global_987");
    expect(htmlWith).toContain("Try again");
    expect(htmlWith).toContain('href="/"');

    const htmlWithout = renderToStaticMarkup(createElement(GlobalError, { error: new Error("Fatal"), reset }));
    expect(htmlWithout).not.toContain('data-testid="error-digest"');

    // GlobalError must use a plain anchor instead of next/link so recovery works even if the root layout/router fails.
    const src = readFileSync(resolve(import.meta.dirname, "../../src/app/global-error.tsx"), "utf8");
    expect(src).not.toContain("next/link");
    expect(src).toContain('<a href="/"');
  });
});
