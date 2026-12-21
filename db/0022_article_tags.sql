-- 0022: tags on articles, and creation times on content (lane P, Shopify parity). Applied once, after 0021; never edit it after it is applied.
-- Additive: code that does not know these columns neither reads nor writes them.
--
--   * cm__articles.tags: the article's tags, as Shopify's Article.tags (default none, so every existing article reads as it did);
--   * created_at on cm__collections, cm__pages, cm__blogs, cm__metaobjects and cm__articles: Shopify's `createdAt` and the CREATED_AT sort key.
--     A row that exists now is given the time it was last updated, the nearest time the engine knows; a new row gets the time it is made.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__articles ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';

ALTER TABLE base.cm__collections ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE base.cm__pages ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE base.cm__blogs ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE base.cm__metaobjects ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE base.cm__articles ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

UPDATE base.cm__collections SET created_at = updated_at WHERE created_at > updated_at;
UPDATE base.cm__pages SET created_at = updated_at WHERE created_at > updated_at;
UPDATE base.cm__blogs SET created_at = updated_at WHERE created_at > updated_at;
UPDATE base.cm__metaobjects SET created_at = updated_at WHERE created_at > updated_at;
UPDATE base.cm__articles SET created_at = updated_at WHERE created_at > updated_at;

COMMIT;
