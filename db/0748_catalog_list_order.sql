-- migrate: no-transaction
-- 0748 (lane CATALOGSQL1): the storefront product list is sorted and paged in Postgres (src/catalog/port.ts, listWindow).
-- cm__list_text_key(text, id) is the SQL half of the list's text order (title, vendor, product type), ties by legacy id. The list orders text as
-- JavaScript orders `text.toLowerCase()`, by UTF-16 code unit, and no database lower() or collation does that in every encoding (a SQL_ASCII
-- database lowers ASCII only; a UTF8 one lowers by its own Unicode version and locale). The key is bytea, compared byte by byte whatever the
-- collation:
--   - text that is all ASCII: the text lower-cased, the byte 0x00, then the id (8 bytes, sign bit flipped, so bytes sort as numbers). Exactly the
--     JS order with ties by id, and one key per product.
--   - any other text, and ASCII text longer than 512 characters: the lower-cased ASCII start, at most its first 512 bytes, then the byte
--     0x80. Every character above ASCII lowers to a first code unit above ASCII, except U+0130 (to "i" U+0307) and the Kelvin sign U+212A
--     (to "k"), which are replaced by their lower case first. So two keys that differ are in JS order; texts that share one (a group) are
--     put in order by the port, in JavaScript. The bound keeps every key within 521 bytes, where a btree entry holds at most 2,704: without
--     it a long ASCII title failed its write and this index's build. Texts that share their first 512 ASCII characters and go on form one
--     group; the app caps a title at 255 characters, so only older or directly written rows reach it.
-- 0x00 sorts below every ASCII character and 0x80 above, so an all-ASCII text sorts before any longer text that starts with it.
-- The key reads only its arguments and the database's encoding, which never changes: IMMUTABLE, and one expression of immutable functions,
-- so the planner inlines it (a function call per row cost several times more). Below, 'İ' is U+0130; 'i̇' is "i" and U+0307 COMBINING DOT
-- ABOVE, its lower case in JavaScript; the character replaced by 'k' is the Kelvin sign U+212A, not the letter K.
-- cm__products_list_title_ix serves the title order (sortKey TITLE, a collection sorted by title) from an index. It is built CONCURRENTLY, so
-- product writes are not blocked while it builds. The build waits for every transaction older than it, so it runs with no lock_timeout:
-- a timeout would stop it part way and leave an INVALID index. Such an index (from an interrupted build) is renamed (SHARE UPDATE EXCLUSIVE,
-- an instant) and dropped CONCURRENTLY, as db/0730 does, so the repair never queues for ACCESS EXCLUSIVE in front of the shop's writers.
-- Additive: a new function and index, used only by code deployed after it. Deploy order: run this file, then deploy. Replay-safe.
SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION base.cm__list_text_key(t text, id bigint) RETURNS bytea LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN length(t) <= 512 AND replace(replace(t, 'İ', 'i̇'), 'K', 'k') !~ '[^\x01-\x7f]'
    THEN decode(replace(translate(replace(t, 'K', 'k'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), '\', '\\'), 'escape')
      || '\x00'::bytea || int8send(id # (-9223372036854775808)::bigint)
    ELSE decode(replace(translate(left(substring(replace(replace(t, 'İ', 'i̇'), 'K', 'k') FROM '^[\x01-\x7f]*'), 512),
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), '\', '\\'), 'escape') || '\x80'::bytea
  END
$$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__products_list_title_ix_invalid;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('base.cm__products_list_title_ix') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__products_list_title_ix RENAME TO cm__products_list_title_ix_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__products_list_title_ix_invalid;

RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__products_list_title_ix ON base.cm__products (org_id, base.cm__list_text_key(title, legacy_id));
