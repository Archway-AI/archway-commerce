# Product taxonomy

Archway Commerce uses Shopify's standard product taxonomy as the category list for products (`cm__products.category_id`).

## Source

- Repository: https://github.com/Shopify/product-taxonomy
- Release tag: `v2026-11`
- File: `categories.en.txt`, shipped as a gzipped asset: https://github.com/Shopify/product-taxonomy/releases/download/v2026-11/categories.en.txt.gz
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

One row per category and per org, in `cm__taxonomy_categories (org_id, id, name, parent_id)`.

- `id` is the Shopify id without the `gid://shopify/TaxonomyCategory/` prefix, for example `aa-2-1`.
- `name` is the last segment of the category path, for example `Arm Warmers & Sleeves`.
- `parent_id` is the id without its last number (`aa-2-1` has the parent `aa-2`). A top-level category such as `aa` has none.

The import is per org. Every org that needs categories gets its own copy of the rows. The release at `v2026-11` has 64,292 categories.

## Running the import

```sh
DATABASE_URL=postgres://... node scripts/import-taxonomy.ts --org <org uuid>                      # downloads the pinned release
DATABASE_URL=postgres://... node scripts/import-taxonomy.ts --org <org uuid> --file categories.en.txt.gz
node scripts/import-taxonomy.ts --org <org uuid> --file categories.en.txt --dry-run                # parse and check only; no database
```

- `--org` is required. The org must already exist.
- `--file` takes a `.txt` or `.txt.gz` file. Without it the script downloads the pinned URL above.
- `--dry-run` reads and checks the file, prints the counts, and writes nothing.

The script fails before it writes anything if a category's parent is not in the file, an id appears twice, or a line cannot be read. It writes parents before children, in batches, inside one transaction, so a failure leaves the table as it was. A rerun writes only the rows whose name or parent changed.

To move to a newer release, change `SOURCE_URL` in `scripts/import-taxonomy.ts` and this page, then rerun the import for each org. Ids that disappear from a release stay in the table, so products that use them keep a valid category.
