# Plan a Shopify theme migration

`archway shopify migrate-theme` reads a Shopify Liquid theme and writes a migration plan for an Archway storefront. It handles Online Store 2.0 themes such as Dawn as well as vintage themes. With `--scaffold`, it also writes a starter Next.js, Hydrogen, or Astro project. The command works offline. It never runs theme code and makes no network requests.

```sh
pnpm archway shopify migrate-theme /path/to/theme \
  --target astro \
  --out ./theme-plan \
  --scaffold ./storefront \
  --api-base-url http://127.0.0.1:4318 \
  --org-id aaff0000-1111-2222-3333-444444444444
```

- `--target` is required. Use `nextjs` for the Next.js App Router, `hydrogen` for React Router routes, or `astro` for Astro file-based pages.
- `--out` sets the plan directory. It defaults to `archway-migration` inside the theme directory, which the scanner does not read.
- `--scaffold` also writes the starter project.
- `--api-base-url` and `--org-id` are optional. They are validated the same way as in `shopify adapt`, and only their values go into `.env.example` and the plan. The generated code reads `ARCHWAY_API_BASE_URL`, `ARCHWAY_ORG_ID` and `ARCHWAY_STOREFRONT_TOKEN` from the server environment.

## What it reads

The scanner reads `layout/`, `templates/` (including `templates/customers/`), `sections/`, `snippets/`, `config/`, `locales/` and `assets/`. Liquid, JSON and JavaScript files are opened. Other assets are only counted. The command refuses symbolic links anywhere in those folders, and it refuses a theme directory that is itself a link. It skips file names Shopify would reject. Limits are 5,000 directory entries (skipped names, extra folders and other entries all count), and 2 MiB per text file, with 64 MiB of text in total. Files are opened without following links and without blocking, and a file that changed between the listing and the read is refused.

The Liquid analysis works on liquidjs tokens, so no tag is registered or rendered. It extracts:

- `{% schema %}` settings, blocks and presets
- object reads such as `product.*`, `section.settings.*`, `settings.*`, metafields and `routes.*`
- `render`, `include`, `section` and `sections` references
- constructs that need review: app blocks (`@app`, `shopify://apps/…`), `content_for_header`, `checkout.liquid`, predictive search, `{% form %}` (including `customer_address`), `{% paginate %}`, `liquid`/`html` settings, Ajax Cart calls (`/cart/add.js` and similar) in `assets/*.js`, and filters with no direct storefront equivalent

## What it writes

The plan directory holds `theme-migration-plan.json` (format `archway.theme-migration-plan.v1`) and `THEME_MIGRATION.md`. Both contain:

- **Routes.** Each template maps to a storefront path, a starter file and a Storefront GraphQL query. The queries are checked against `src/storefront.schema.graphql`.
- **Sections.** Each `{% schema %}` maps to Archway field types. Dawn sections with a landing-page equivalent in `src/content/sections/definitions.ts`, such as `image-banner` → `section_hero`, are matched to it.
- **Design tokens.** Colours, fonts, radii and spacing come from `config/settings_data.json`, along with checkout theme hints.
- **Readiness.** Each template and section is marked `auto_mapped`, `ai_assisted` or `manual_review`, with the reasons. Every template, section, snippet, layout and design token cites its source file (and line, where one applies). Reasons that come from a manual review item or a metafield read cite `file:line`. Other reasons, such as a missing `{% schema %}` or an unmatched section type, describe the whole cited file. Each manual review item cites `file:line`.

`THEME_MIGRATION.md` starts with a security note. Every value it copies from the theme, such as names, setting IDs, block types, section instance IDs, reasons, review details and diagnostics, appears as a single inline code span, so it cannot form a link, heading or HTML, or end the span. Line breaks and control characters become spaces, and each value is capped at 80 characters, ending in `...` when cut. The JSON plan keeps the full text.

For `nextjs` and `hydrogen`, the scaffold adds `styles/theme-tokens.css`, `lib/archway-storefront.ts`, `lib/queries.ts`, a route file for each mapped template, and typed React `.tsx` template and section stubs (`app/layout.tsx` for `nextjs`, React Router route modules for `hydrogen`). For `astro`, it writes `src/styles/tokens.css`, `src/lib/storefront.ts`, `src/lib/queries.ts`, `src/layouts/Layout.astro`, Astro pages under `src/pages/`, and `.astro` template and section stubs under `src/components/`.

## Safety

- Output files are staged and hard-linked into place. A run never replaces a file with different contents. The `--out` and `--scaffold` directories are both checked before anything is written. If either has a conflicting file, nothing is written to either directory and the command exits 1. Re-running on the same theme leaves identical files in place.
- Writes never pass through symbolic links. Every generated file name comes from a fixed table or a slug that matches `^[a-z0-9][a-z0-9._-]*$`. A template or section name like `../../evil` is reported, not written.
- Theme text reaches generated TypeScript only as escaped JSON literals. A `__proto__` key is written as the computed key `["__proto__"]`, so it never sets an object's prototype. Lookups keyed by theme names never read `Object.prototype` members. CSS values must match a strict allowlist; any value that fails it, including numbers in exponent form such as `1e-7`, is dropped and reported under Diagnostics.
- Output is deterministic. Keys and lists are sorted, and the plan holds no timestamps or absolute paths.

Review items leave the exit status at zero. Invalid options, an unreadable theme, a refused link or a conflicting file exit with status one.

```sh
node --test scripts/shopify-migrate-theme.test.ts
```
