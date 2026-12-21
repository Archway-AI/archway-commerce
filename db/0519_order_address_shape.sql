-- 0519: orders and draft orders keep their addresses in one shape, Shopify's MailingAddress (lane ADMINFIX1, fixed in ADMINFIX2). A data rewrite that cannot be undone.
-- Until now a checkout stored Stripe's nested shape ({ name, address: { line1, line2, city, state, postal_code, country } }) while a draft order or an import stored whatever
-- object it was given, so each reader of an order read one of them and showed nothing for the other.
--   * cm__orders and cm__draft_orders, shipping_address and billing_address: every object that does not hold all thirteen MailingAddress keys, or holds a number where
--     text belongs, is rewritten to hold them: name, firstName, lastName, company, address1, address2, city, province, provinceCode, zip, country, countryCode, phone
--     (null where unknown). An object that holds at least one value is kept; one that holds none becomes null, as the code that writes an address does (src/orders/address.ts).
--   * A number becomes its text. Foreign names are read as the field they are: postcode and postal_code as zip, region as province, line1 and line2 as address1 and address2,
--     address3 is added to address2 after ", ". Stripe's `state` is a code (three letters or digits at most) in provinceCode, anything longer a name in province.
--     A country the row names keeps the name it has; a country with only a code gets the code's English name.
--   * Nothing is lost: before any row changes, a check reads every row that will be rewritten and raises (the whole file stops, no row changes) when a non-empty value of the
--     old object is not in the new one. The error names the table and the row ids, never a value. Look at those rows, fix them, and run the file again. No copy of the old value is kept.
--   * The rows' updated_at and version are not touched: no order changed, so no webhook is due.
-- Deploy order (docs/migrations.md): deploy the code that reads and writes the new shape first, then apply this file, then rerun the WHOLE file once when the old deployment
-- is idle (psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f db/0519_order_address_shape.sql). Old code writes Stripe's shape until it stops; the rerun rewrites those rows.
-- Replay-safe: a row that already holds all thirteen keys, all as text or null, is left alone, so running the file again changes nothing (src/orders/address-migration.test.ts).
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The English name of a region, from Intl.DisplayNames (src/orders/address-migration.test.ts compares every entry with it).
CREATE OR REPLACE FUNCTION pg_temp.cm_country_name(code text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$
  SELECT '{"AC":"Ascension Island","AD":"Andorra","AE":"United Arab Emirates","AF":"Afghanistan","AG":"Antigua & Barbuda","AI":"Anguilla","AL":"Albania","AM":"Armenia","AN":"Curaçao","AO":"Angola","AQ":"Antarctica","AR":"Argentina","AS":"American Samoa","AT":"Austria","AU":"Australia","AW":"Aruba","AX":"Åland Islands","AZ":"Azerbaijan","BA":"Bosnia & Herzegovina","BB":"Barbados","BD":"Bangladesh","BE":"Belgium","BF":"Burkina Faso","BG":"Bulgaria","BH":"Bahrain","BI":"Burundi","BJ":"Benin","BL":"St. Barthélemy","BM":"Bermuda","BN":"Brunei","BO":"Bolivia","BQ":"Caribbean Netherlands","BR":"Brazil","BS":"Bahamas","BT":"Bhutan","BU":"Myanmar (Burma)","BV":"Bouvet Island","BW":"Botswana","BY":"Belarus","BZ":"Belize","CA":"Canada","CC":"Cocos (Keeling) Islands","CD":"Congo - Kinshasa","CF":"Central African Republic","CG":"Congo - Brazzaville","CH":"Switzerland","CI":"Côte d’Ivoire","CK":"Cook Islands","CL":"Chile","CM":"Cameroon","CN":"China","CO":"Colombia","CP":"Clipperton Island","CQ":"Sark","CR":"Costa Rica","CS":"Serbia","CU":"Cuba","CV":"Cape Verde","CW":"Curaçao","CX":"Christmas Island","CY":"Cyprus","CZ":"Czechia","DD":"Germany","DE":"Germany","DG":"Diego Garcia","DJ":"Djibouti","DK":"Denmark","DM":"Dominica","DO":"Dominican Republic","DY":"Benin","DZ":"Algeria","EA":"Ceuta & Melilla","EC":"Ecuador","EE":"Estonia","EG":"Egypt","EH":"Western Sahara","ER":"Eritrea","ES":"Spain","ET":"Ethiopia","EU":"European Union","EZ":"Eurozone","FI":"Finland","FJ":"Fiji","FK":"Falkland Islands","FM":"Micronesia","FO":"Faroe Islands","FR":"France","FX":"France","GA":"Gabon","GB":"United Kingdom","GD":"Grenada","GE":"Georgia","GF":"French Guiana","GG":"Guernsey","GH":"Ghana","GI":"Gibraltar","GL":"Greenland","GM":"Gambia","GN":"Guinea","GP":"Guadeloupe","GQ":"Equatorial Guinea","GR":"Greece","GS":"South Georgia & South Sandwich Islands","GT":"Guatemala","GU":"Guam","GW":"Guinea-Bissau","GY":"Guyana","HK":"Hong Kong SAR China","HM":"Heard & McDonald Islands","HN":"Honduras","HR":"Croatia","HT":"Haiti","HU":"Hungary","HV":"Burkina Faso","IC":"Canary Islands","ID":"Indonesia","IE":"Ireland","IL":"Israel","IM":"Isle of Man","IN":"India","IO":"British Indian Ocean Territory","IQ":"Iraq","IR":"Iran","IS":"Iceland","IT":"Italy","JE":"Jersey","JM":"Jamaica","JO":"Jordan","JP":"Japan","KE":"Kenya","KG":"Kyrgyzstan","KH":"Cambodia","KI":"Kiribati","KM":"Comoros","KN":"St. Kitts & Nevis","KP":"North Korea","KR":"South Korea","KW":"Kuwait","KY":"Cayman Islands","KZ":"Kazakhstan","LA":"Laos","LB":"Lebanon","LC":"St. Lucia","LI":"Liechtenstein","LK":"Sri Lanka","LR":"Liberia","LS":"Lesotho","LT":"Lithuania","LU":"Luxembourg","LV":"Latvia","LY":"Libya","MA":"Morocco","MC":"Monaco","MD":"Moldova","ME":"Montenegro","MF":"St. Martin","MG":"Madagascar","MH":"Marshall Islands","MK":"North Macedonia","ML":"Mali","MM":"Myanmar (Burma)","MN":"Mongolia","MO":"Macao SAR China","MP":"Northern Mariana Islands","MQ":"Martinique","MR":"Mauritania","MS":"Montserrat","MT":"Malta","MU":"Mauritius","MV":"Maldives","MW":"Malawi","MX":"Mexico","MY":"Malaysia","MZ":"Mozambique","NA":"Namibia","NC":"New Caledonia","NE":"Niger","NF":"Norfolk Island","NG":"Nigeria","NH":"Vanuatu","NI":"Nicaragua","NL":"Netherlands","NO":"Norway","NP":"Nepal","NR":"Nauru","NU":"Niue","NZ":"New Zealand","OM":"Oman","PA":"Panama","PE":"Peru","PF":"French Polynesia","PG":"Papua New Guinea","PH":"Philippines","PK":"Pakistan","PL":"Poland","PM":"St. Pierre & Miquelon","PN":"Pitcairn Islands","PR":"Puerto Rico","PS":"Palestinian Territories","PT":"Portugal","PW":"Palau","PY":"Paraguay","QA":"Qatar","QO":"Outlying Oceania","RE":"Réunion","RH":"Zimbabwe","RO":"Romania","RS":"Serbia","RU":"Russia","RW":"Rwanda","SA":"Saudi Arabia","SB":"Solomon Islands","SC":"Seychelles","SD":"Sudan","SE":"Sweden","SG":"Singapore","SH":"St. Helena","SI":"Slovenia","SJ":"Svalbard & Jan Mayen","SK":"Slovakia","SL":"Sierra Leone","SM":"San Marino","SN":"Senegal","SO":"Somalia","SR":"Suriname","SS":"South Sudan","ST":"São Tomé & Príncipe","SU":"Russia","SV":"El Salvador","SX":"Sint Maarten","SY":"Syria","SZ":"Eswatini","TA":"Tristan da Cunha","TC":"Turks & Caicos Islands","TD":"Chad","TF":"French Southern Territories","TG":"Togo","TH":"Thailand","TJ":"Tajikistan","TK":"Tokelau","TL":"Timor-Leste","TM":"Turkmenistan","TN":"Tunisia","TO":"Tonga","TP":"Timor-Leste","TR":"Türkiye","TT":"Trinidad & Tobago","TV":"Tuvalu","TW":"Taiwan","TZ":"Tanzania","UA":"Ukraine","UG":"Uganda","UK":"United Kingdom","UM":"U.S. Outlying Islands","UN":"United Nations","US":"United States","UY":"Uruguay","UZ":"Uzbekistan","VA":"Vatican City","VC":"St. Vincent & Grenadines","VD":"Vietnam","VE":"Venezuela","VG":"British Virgin Islands","VI":"U.S. Virgin Islands","VN":"Vietnam","VU":"Vanuatu","WF":"Wallis & Futuna","WS":"Samoa","XA":"Pseudo-Accents","XB":"Pseudo-Bidi","XK":"Kosovo","YD":"Yemen","YE":"Yemen","YT":"Mayotte","YU":"Serbia","ZA":"South Africa","ZM":"Zambia","ZR":"Congo - Kinshasa","ZW":"Zimbabwe"}'::jsonb ->> code
$f$;

CREATE OR REPLACE FUNCTION pg_temp.cm_txt(j jsonb, k text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$
  SELECT nullif(regexp_replace(j ->> k, '^\s+|\s+$', '', 'g'), '') WHERE jsonb_typeof(j -> k) IN ('string', 'number')
$f$;

CREATE OR REPLACE FUNCTION pg_temp.cm_mailing_address(src jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
  WITH raw AS (
    -- Stripe's nested shape keeps the street fields in `address`; every other shape keeps them at the top.
    SELECT src AS top, CASE WHEN jsonb_typeof(src -> 'address') = 'object' THEN src -> 'address' ELSE src END AS a
  ), f AS (
    SELECT
      top, a,
      pg_temp.cm_txt(a, 'state') AS state,
      coalesce(pg_temp.cm_txt(a, 'firstName'), pg_temp.cm_txt(a, 'first_name')) AS given_first,
      coalesce(pg_temp.cm_txt(a, 'lastName'), pg_temp.cm_txt(a, 'last_name')) AS given_last,
      regexp_replace(pg_temp.cm_txt(top, 'name'), '\s+', ' ', 'g') AS raw_name,
      pg_temp.cm_txt(a, 'country') AS country_text
    FROM raw
  ), g AS (
    SELECT *, coalesce(raw_name, nullif(concat_ws(' ', given_first, given_last), '')) AS name FROM f
  ), h AS (
    SELECT
      g.*,
      upper(coalesce(pg_temp.cm_txt(a, 'countryCode'), pg_temp.cm_txt(a, 'country_code'), pg_temp.cm_txt(a, 'countryCodeV2'),
        CASE WHEN country_text ~ '^[A-Za-z]{2}$' THEN country_text END)) AS country_code,
      upper(coalesce(pg_temp.cm_txt(a, 'provinceCode'), pg_temp.cm_txt(a, 'province_code'), pg_temp.cm_txt(a, 'zoneCode'),
        CASE WHEN state ~ '^[A-Za-z0-9]{1,3}$' THEN state END)) AS province_code
    FROM g
  ), r AS (
    SELECT
      name,
      coalesce(given_first, split_part(name, ' ', 1)) AS first_name,
      coalesce(given_last, nullif(substr(name, length(split_part(name, ' ', 1)) + 2), '')) AS last_name,
      pg_temp.cm_txt(a, 'company') AS company,
      coalesce(pg_temp.cm_txt(a, 'address1'), pg_temp.cm_txt(a, 'line1')) AS address1,
      -- address3 goes after address2 (or line2), joined by ", ".
      nullif(concat_ws(', ', coalesce(pg_temp.cm_txt(a, 'address2'), pg_temp.cm_txt(a, 'line2')), pg_temp.cm_txt(a, 'address3')), '') AS address2,
      pg_temp.cm_txt(a, 'city') AS city,
      coalesce(pg_temp.cm_txt(a, 'province'), pg_temp.cm_txt(a, 'region'), CASE WHEN state !~ '^[A-Za-z0-9]{1,3}$' THEN state END) AS province,
      province_code,
      coalesce(pg_temp.cm_txt(a, 'zip'), pg_temp.cm_txt(a, 'postal_code'), pg_temp.cm_txt(a, 'postalCode'), pg_temp.cm_txt(a, 'postcode')) AS zip,
      -- The name the row gave, else the English name of its code. A two-letter `country` is the code.
      CASE WHEN country_text IS NOT NULL AND upper(country_text) IS DISTINCT FROM country_code THEN country_text
           WHEN country_code IS NOT NULL THEN coalesce(pg_temp.cm_country_name(country_code), country_code) END AS country,
      country_code,
      coalesce(pg_temp.cm_txt(a, 'phone'), pg_temp.cm_txt(top, 'phone')) AS phone
    FROM h
  ), built AS (
    SELECT jsonb_build_object(
      'name', name, 'firstName', nullif(first_name, ''), 'lastName', last_name, 'company', company, 'address1', address1, 'address2', address2, 'city', city,
      'province', province, 'provinceCode', province_code, 'zip', zip, 'country', country, 'countryCode', country_code, 'phone', phone) AS address
    FROM r
  )
  -- An object that holds no value is no address.
  SELECT address FROM built WHERE jsonb_strip_nulls(address) <> '{}'::jsonb
$f$;

-- A row is rewritten when it is an object that lacks one of the thirteen keys or holds a number in one of them. A row in the new shape, and one that is not an object, are left alone.
CREATE OR REPLACE FUNCTION pg_temp.cm_needs_rewrite(a jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT jsonb_typeof(a) = 'object' AND (
    NOT (a ?& ARRAY['name', 'firstName', 'lastName', 'company', 'address1', 'address2', 'city', 'province', 'provinceCode', 'zip', 'country', 'countryCode', 'phone'])
    OR EXISTS (SELECT 1 FROM jsonb_each(a) AS e WHERE jsonb_typeof(e.value) = 'number'))
$f$;

-- Every non-empty scalar a JSON value holds, at any depth (objects and lists are walked), as lower-case trimmed text with runs of space as one.
CREATE OR REPLACE FUNCTION pg_temp.cm_leaves(j jsonb) RETURNS SETOF text LANGUAGE sql IMMUTABLE AS $f$
  WITH RECURSIVE t(v) AS (
    SELECT j
    UNION ALL
    SELECT c.value FROM t, LATERAL (
      SELECT e.value FROM jsonb_each(CASE WHEN jsonb_typeof(t.v) = 'object' THEN t.v ELSE '{}'::jsonb END) AS e
      UNION ALL
      SELECT x.value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.v) = 'array' THEN t.v ELSE '[]'::jsonb END) AS x
    ) AS c
  )
  SELECT leaf FROM (
    SELECT lower(btrim(regexp_replace(v #>> '{}', '\s+', ' ', 'g'))) AS leaf FROM t WHERE jsonb_typeof(v) IN ('string', 'number', 'boolean')
  ) AS l WHERE leaf <> ''
$f$;

-- True when `old` holds a value that `new` does not: a leaf of old is neither a leaf of new nor a whole ", "-separated run inside one (address3 joins address2).
CREATE OR REPLACE FUNCTION pg_temp.cm_loses(old jsonb, new jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT EXISTS (
    SELECT 1 FROM pg_temp.cm_leaves(old) AS o(leaf)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_temp.cm_leaves(coalesce(new, 'null'::jsonb)) AS n(leaf)
      WHERE n.leaf = o.leaf OR position(', ' || o.leaf || ', ' IN ', ' || n.leaf || ', ') > 0))
$f$;

-- The same check, as part of each write: a row that old code wrote between the check below and its UPDATE is read again, inside the UPDATE, under the row's lock.
CREATE OR REPLACE FUNCTION pg_temp.cm_rewrite(col text, id uuid, a jsonb) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE
  rewritten jsonb := pg_temp.cm_mailing_address(a);
BEGIN
  IF pg_temp.cm_loses(a, rewritten) THEN
    RAISE EXCEPTION '0519 stopped, nothing was changed: % of row % holds a value the new shape cannot keep. Fix that row and run the file again.', col, id;
  END IF;
  RETURN rewritten;
END
$f$;

-- The check. It reads every row the UPDATEs below would rewrite, before any of them runs, and stops the file if one would lose a value.
-- The message names the table, the column and the row ids (at most twenty) and never a value: an address is personal data.
DO $check$
DECLARE
  found text[];
  total integer;
BEGIN
  WITH old AS (
    SELECT 'cm__orders.shipping_address' AS col, id, shipping_address AS a FROM base.cm__orders
    UNION ALL SELECT 'cm__orders.billing_address', id, billing_address FROM base.cm__orders
    UNION ALL SELECT 'cm__draft_orders.shipping_address', id, shipping_address FROM base.cm__draft_orders
    UNION ALL SELECT 'cm__draft_orders.billing_address', id, billing_address FROM base.cm__draft_orders
  ), lossy AS (
    SELECT col, id FROM old WHERE CASE WHEN pg_temp.cm_needs_rewrite(a) THEN pg_temp.cm_loses(a, pg_temp.cm_mailing_address(a)) ELSE false END
  )
  SELECT count(*), (SELECT array_agg(col || ' ' || id ORDER BY col, id) FROM (SELECT * FROM lossy ORDER BY col, id LIMIT 20) AS first_rows) INTO total, found FROM lossy;
  IF total > 0 THEN
    RAISE EXCEPTION '0519 stopped, nothing was changed: % address(es) hold a value the new shape cannot keep (first rows: %). Fix those rows and run the file again.', total, array_to_string(found, ', ');
  END IF;
END
$check$;

UPDATE base.cm__orders SET shipping_address = pg_temp.cm_rewrite('cm__orders.shipping_address', id, shipping_address) WHERE pg_temp.cm_needs_rewrite(shipping_address);
UPDATE base.cm__orders SET billing_address = pg_temp.cm_rewrite('cm__orders.billing_address', id, billing_address) WHERE pg_temp.cm_needs_rewrite(billing_address);
UPDATE base.cm__draft_orders SET shipping_address = pg_temp.cm_rewrite('cm__draft_orders.shipping_address', id, shipping_address) WHERE pg_temp.cm_needs_rewrite(shipping_address);
UPDATE base.cm__draft_orders SET billing_address = pg_temp.cm_rewrite('cm__draft_orders.billing_address', id, billing_address) WHERE pg_temp.cm_needs_rewrite(billing_address);
COMMIT;
