-- 0009: discovery and the content model (sprint A4). Applied once, after 0008; never edit it after it is applied. Additive: code that does not
-- know these tables or columns neither reads nor writes them. Deploy order: run this file, then deploy.
--
--   * navigation menus and their items (Storefront `menu(handle)`) and URL redirects (`urlRedirects`);
--   * custom data: metafield definitions and values, metaobject definitions and entries, and the files that references can point at;
--   * filter settings: which filters a shop shows, in what order, under what label (a shop with no rows shows none);
--   * smart collections: `cm__collections.rule_set` (null for a manual collection); membership stays in cm__collection_products;
--   * the shop's brand (`Shop.brand`).
-- Shopify's product taxonomy goes into the existing cm__taxonomy_categories by scripts/import-taxonomy.ts, not by this file.
BEGIN;

-- Menus. A menu item is a link to a resource (resource_id: a uuid as text, or a policy kind) or a bare URL (HTTP). Items nest; the
-- storefront reads three levels. Deleting a menu or an item deletes what hangs below it.
CREATE TABLE IF NOT EXISTS base.cm__menus (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  handle text NOT NULL,
  title text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, handle),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

CREATE TABLE IF NOT EXISTS base.cm__menu_items (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  menu_id uuid NOT NULL,
  parent_id uuid,
  position integer NOT NULL DEFAULT 0,
  title text NOT NULL,
  type text NOT NULL CHECK (type IN ('ARTICLE','BLOG','CATALOG','COLLECTION','COLLECTIONS','CUSTOMER_ACCOUNT_PAGE','FRONTPAGE','HTTP','METAOBJECT','PAGE','PRODUCT','SEARCH','SHOP_POLICY')),
  resource_id text,
  url text,
  tags text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, menu_id) REFERENCES base.cm__menus (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, parent_id) REFERENCES base.cm__menu_items (org_id, id) ON DELETE CASCADE,
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX IF NOT EXISTS cm__menu_items_menu_ix ON base.cm__menu_items (org_id, menu_id, position);

-- URL redirects: an old path and where it goes. A path is matched whole, case-insensitively.
CREATE TABLE IF NOT EXISTS base.cm__url_redirects (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  path text NOT NULL CHECK (path LIKE '/%'),
  target text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__url_redirects_path_ux ON base.cm__url_redirects (org_id, lower(path));

-- Files that a file reference can point at (Shopify's MediaImage, GenericFile and Video).
CREATE TABLE IF NOT EXISTS base.cm__files (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('image','generic_file','video')),
  url text NOT NULL,
  alt text,
  mime_type text,
  width integer,
  height integer,
  size_bytes bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Metafield definitions: what a (namespace, key) holds on one kind of resource. The Storefront API shows a metafield only when its
-- definition allows storefront reads (Shopify's PUBLIC_READ).
CREATE TABLE IF NOT EXISTS base.cm__metafield_definitions (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  owner_type text NOT NULL CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP')),
  namespace text NOT NULL,
  key text NOT NULL,
  name text NOT NULL,
  description text,
  type text NOT NULL,
  validations jsonb NOT NULL DEFAULT '[]',
  storefront_access boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, owner_type, namespace, key),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Metafield values. owner_id is the resource's uuid (the org id for the shop). The owner is not a foreign key because it points at one of
-- several tables; the write path checks it and the delete paths of those resources clear their rows.
CREATE TABLE IF NOT EXISTS base.cm__metafields (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  owner_type text NOT NULL CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP')),
  owner_id uuid NOT NULL,
  namespace text NOT NULL,
  key text NOT NULL,
  type text NOT NULL,
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, owner_type, owner_id, namespace, key),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
CREATE INDEX IF NOT EXISTS cm__metafields_key_ix ON base.cm__metafields (org_id, owner_type, namespace, key);

-- Metaobject definitions: a type and its fields (field_definitions: [{key, name, type, required, validations}]).
CREATE TABLE IF NOT EXISTS base.cm__metaobject_definitions (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  type text NOT NULL,
  name text NOT NULL,
  description text,
  display_name_key text,
  field_definitions jsonb NOT NULL DEFAULT '[]',
  storefront_access boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, type),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Metaobject entries. fields maps a field key to its value as text, the way metafield values are stored. Only 'active' entries reach the storefront.
CREATE TABLE IF NOT EXISTS base.cm__metaobjects (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  definition_id uuid NOT NULL,
  handle text NOT NULL,
  fields jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, definition_id, handle),
  FOREIGN KEY (org_id, definition_id) REFERENCES base.cm__metaobject_definitions (org_id, id)
);

-- Which filters a shop shows. key: availability, price, product_type, vendor, tag, category, option:<name>, metafield:<namespace>.<key>,
-- variant_metafield:<namespace>.<key>. A shop with no rows shows no filters (what the recorded mock.shop returns).
CREATE TABLE IF NOT EXISTS base.cm__filter_settings (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  key text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  label text,
  enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, key),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Smart collections: {"appliedDisjunctively": bool, "rules": [{"column", "relation", "condition"}]}; null for a manual collection.
ALTER TABLE base.cm__collections ADD COLUMN IF NOT EXISTS rule_set jsonb;

-- The shop's brand, for Storefront `shop.brand`.
ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS brand_slogan text,
  ADD COLUMN IF NOT EXISTS brand_short_description text,
  ADD COLUMN IF NOT EXISTS brand_logo_url text,
  ADD COLUMN IF NOT EXISTS brand_square_logo_url text,
  ADD COLUMN IF NOT EXISTS brand_cover_url text;
COMMIT;
