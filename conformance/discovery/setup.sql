-- Rows the discovery fixtures read. `:org` is the shop's org id. Every id is in 91000000000xx so teardown.sql can remove exactly these rows.
insert into base.cm__menus (org_id, id, legacy_id, handle, title) values
  (:org, '00000000-0000-4000-8000-000000009101', 9100000000001, 'main-menu', 'Main menu');
insert into base.cm__menu_items (org_id, id, legacy_id, menu_id, parent_id, position, title, type, resource_id, url) values
  (:org, '00000000-0000-4000-8000-000000009111', 9100000000011, '00000000-0000-4000-8000-000000009101', null, 0, 'Home', 'FRONTPAGE', null, null),
  (:org, '00000000-0000-4000-8000-000000009112', 9100000000012, '00000000-0000-4000-8000-000000009101', null, 1, 'Shop', 'CATALOG', null, null),
  (:org, '00000000-0000-4000-8000-000000009113', 9100000000013, '00000000-0000-4000-8000-000000009101', '00000000-0000-4000-8000-000000009112', 0, 'Men', 'COLLECTION',
     (select id::text from base.cm__collections where org_id = :org and handle = 'men'), null),
  (:org, '00000000-0000-4000-8000-000000009114', 9100000000014, '00000000-0000-4000-8000-000000009101', null, 2, 'Contact', 'HTTP', null, 'https://example.com/contact');

insert into base.cm__url_redirects (org_id, id, legacy_id, path, target) values
  (:org, '00000000-0000-4000-8000-000000009121', 9100000000021, '/old-hoodie', '/products/hoodie'),
  (:org, '00000000-0000-4000-8000-000000009122', 9100000000022, '/old-hoodie-2', 'https://example.com/elsewhere');

insert into base.cm__metaobject_definitions (org_id, id, legacy_id, type, name, display_name_key, field_definitions) values
  (:org, '00000000-0000-4000-8000-000000009131', 9100000000031, 'swatch', 'Swatch', 'name',
   '[{"key":"name","name":"Name","type":"single_line_text_field","required":true},{"key":"color","name":"Colour","type":"color"}]');
insert into base.cm__metaobjects (org_id, id, legacy_id, definition_id, handle, fields, status, updated_at) values
  (:org, '00000000-0000-4000-8000-000000009141', 9100000000041, '00000000-0000-4000-8000-000000009131', 'red', '{"name":"Red","color":"#FF0000"}', 'active', '2026-01-02 03:04:05+00'),
  (:org, '00000000-0000-4000-8000-000000009142', 9100000000042, '00000000-0000-4000-8000-000000009131', 'blue', '{"name":"Blue"}', 'active', '2026-01-03 03:04:05+00'),
  (:org, '00000000-0000-4000-8000-000000009143', 9100000000043, '00000000-0000-4000-8000-000000009131', 'hidden', '{"name":"Hidden"}', 'draft', '2026-01-04 03:04:05+00');

insert into base.cm__metafield_definitions (org_id, id, legacy_id, owner_type, namespace, key, name, description, type) values
  (:org, '00000000-0000-4000-8000-000000009151', 9100000000051, 'PRODUCT', 'custom', 'material', 'Material', 'What it is made of', 'single_line_text_field'),
  (:org, '00000000-0000-4000-8000-000000009152', 9100000000052, 'PRODUCT', 'custom', 'related', 'Related', null, 'list.product_reference'),
  (:org, '00000000-0000-4000-8000-000000009153', 9100000000053, 'PRODUCT', 'custom', 'secret', 'Secret', null, 'single_line_text_field');
update base.cm__metafield_definitions set storefront_access = false where org_id = :org and legacy_id = 9100000000053;
insert into base.cm__metafields (org_id, id, legacy_id, owner_type, owner_id, namespace, key, type, value, created_at, updated_at)
  select :org, v.id::uuid, v.legacy_id, 'PRODUCT', p.id, 'custom', v.key, v.type, v.value, '2026-01-05 03:04:05+00', '2026-01-06 03:04:05+00'
  from base.cm__products p, (values
    ('00000000-0000-4000-8000-000000009161', 9100000000061::bigint, 'material', 'single_line_text_field', 'Organic cotton'),
    ('00000000-0000-4000-8000-000000009162', 9100000000062::bigint, 'related', 'list.product_reference', '["gid://shopify/Product/7982856273942"]'),
    ('00000000-0000-4000-8000-000000009163', 9100000000063::bigint, 'secret', 'single_line_text_field', 'hidden')) as v(id, legacy_id, key, type, value)
  where p.org_id = :org and p.handle = 'slides';

update base.cm__shops set brand_slogan = 'Made to last', brand_short_description = 'Clothes for every day', brand_logo_url = 'https://cdn.example.com/logo.png' where org_id = :org;

insert into base.cm__filter_settings (org_id, key, position, label) values
  (:org, 'availability', 0, 'Availability'), (:org, 'price', 1, 'Price'), (:org, 'vendor', 2, 'Vendor'), (:org, 'tag', 3, 'Tag');
