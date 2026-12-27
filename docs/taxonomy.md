# Product taxonomy

Archway Commerce uses Shopify's standard product taxonomy as the category list for products (`cm__products.category_id`).

## Source

- Repository: https://github.com/Shopify/product-taxonomy
- Release tag: `v2026-11`
- File: `categories.en.txt`, shipped as a gzipped asset: https://github.com/Shopify/product-taxonomy/releases/download/v2026-11/categories.en.txt.gz
- [Full English release](https://github.com/Shopify/product-taxonomy/releases/download/v2026-11/taxonomy.en.json.gz) with category attributes and choices
- Licence: MIT. Copyright (c) Shopify
- The data is not vendored. Nothing from the taxonomy is committed to this repository. The import script downloads the pinned release each time you run it.

The MIT licence requires its copyright line and permission notice to stay with copies of the data. The text is below, taken from https://raw.githubusercontent.com/Shopify/product-taxonomy/main/LICENSE. Keep it with any copy of the data you store or share.

```
Copyright (c) Shopify

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## What the table holds

Each shop has its own rows in `cm__taxonomy_categories`.

- `id` is the Shopify id without the `gid://shopify/TaxonomyCategory/` prefix, for example `aa-2-1`.
- `name` is the last segment of the category path, for example `Arm Warmers & Sleeves`.
- `parent_id` is the id without its last number (`aa-2-1` has the parent `aa-2`). A top-level category such as `aa` has none.
- `attributes` holds the ordered category labels, handles and links to `cm__taxonomy_attributes`. Several labels can share one list of choices.
- `is_archived` hides a category from discovery. Direct lookups and existing product references keep working.

The import is per org. Every org that needs categories gets its own copy of the rows. The release at `v2026-11` has 64,292 categories.

## Running the import

```sh
DATABASE_URL=postgres://... node scripts/import-taxonomy.ts --org <org uuid>                      # downloads the pinned release
DATABASE_URL=postgres://... node scripts/import-taxonomy.ts --org <org uuid> --file categories.en.txt.gz
node scripts/import-taxonomy.ts --org <org uuid> --file categories.en.txt --dry-run                # parse and check only; no database
```

- `--org` is required. The org must already exist.
- `--file` accepts plain or gzipped text or JSON. Without it the script downloads the pinned release. The default text import leaves existing category attributes in place.
- `--full` downloads the JSON release and verifies its SHA-256 digest. The importer also accepts a local JSON snapshot without comparing it to the pinned file.
- `--archive-missing` marks categories absent from a full snapshot as archived in the target shop. Use it only with a complete replacement dataset. Including a category in a later import restores it.
- `--dry-run` reads and checks the file, prints the counts, and writes nothing.

The script fails before it writes anything if a category's parent is not in the file, an id appears twice, or a line cannot be read. It writes parents before children, in batches, inside one transaction, so a failure leaves the table as it was. A rerun writes only changed rows. An advisory lock serializes imports for the same shop.

## Importing choices

Full JSON imports require Cargo and the Rust toolchain pinned in `crates/taxonomy`. The CLI builds the locked release parser when needed. It accepts up to 1 GiB of decoded input and returns up to 128 MiB of projected JSON. The English release includes 12,333 choice lists and 127,383 values. The parser checks IDs, unique handles, parents and attribute references before the database transaction starts.

```sh
node scripts/import-taxonomy.ts --org <org uuid> --full --dry-run
DATABASE_URL=postgres://... node scripts/import-taxonomy.ts --org <org uuid> --full
DATABASE_URL=postgres://... node scripts/import-taxonomy.ts --org <org uuid> --file taxonomy.en.json.gz --archive-missing
```

When upgrading, update the release URL and full download digest in `scripts/import-taxonomy.ts` and the release information on this page. Verify a dry run before importing for each shop.

## Merchant workflow

In the product editor, search for a category and save the product. In custom data settings, select the categories that apply to a product metafield definition. The editor shows definitions for the saved category and definitions with no category restriction. A parent category does not implicitly include its descendants. Changing categories preserves values on the product. Clearing the restriction makes the field available to all products again.

The Admin API supports [category constraints](https://shopify.dev/docs/apps/build/metafields/conditional-metafield-definitions), [taxonomy browsing](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Taxonomy), product category reads and direct node lookups. Discovery starts at the roots. Search uses case-insensitive substrings of category names. Siblings exclude the selected category. The imported English dataset supplies choice lists only. Measurement attributes and Shopify's search ranking remain unverified.
