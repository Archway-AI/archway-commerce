delete from base.cm__filter_settings where org_id = :org;
update base.cm__shops set brand_slogan = null, brand_short_description = null, brand_logo_url = null where org_id = :org;
delete from base.cm__metafields where org_id = :org and legacy_id between 9100000000001 and 9100000000099;
delete from base.cm__metafield_definitions where org_id = :org and legacy_id between 9100000000001 and 9100000000099;
delete from base.cm__metaobjects where org_id = :org and legacy_id between 9100000000001 and 9100000000099;
delete from base.cm__metaobject_definitions where org_id = :org and legacy_id between 9100000000001 and 9100000000099;
delete from base.cm__url_redirects where org_id = :org and legacy_id between 9100000000001 and 9100000000099;
delete from base.cm__menus where org_id = :org and legacy_id between 9100000000001 and 9100000000099;
