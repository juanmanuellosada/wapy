-- Rewrites stored Supabase Storage URLs to the S3 (RustFS) public URL.
-- Bucket names and object paths are unchanged, so only the prefix moves:
--   <from>/storage/v1/object/public/<bucket>/<path>  ->  <to>/<bucket>/<path>
-- Scans every text, text[] and json/jsonb column in `public` (today:
-- products.image_urls, stores.logo_url and the banner inside stores.theme).
-- Idempotent; runs in one transaction and prints what it changed.
--
--   psql ... -v ON_ERROR_STOP=1 -v from=https://<ref>.supabase.co \
--            -v to=https://wapy-s3.18-231-64-171.sslip.io -f rewrite-storage-urls.sql
BEGIN;
SELECT set_config('wapy.url_from', rtrim(:'from', '/') || '/storage/v1/object/public/', true),
       set_config('wapy.url_to', rtrim(:'to', '/') || '/', true);

DO $$
DECLARE
  r record;
  n bigint;
  src text := current_setting('wapy.url_from');
  dst text := current_setting('wapy.url_to');
  expr text;
BEGIN
  FOR r IN
    SELECT table_name, column_name, udt_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND udt_name IN ('text', 'varchar', '_text', '_varchar', 'json', 'jsonb')
  LOOP
    expr := CASE
      WHEN r.udt_name IN ('_text', '_varchar') THEN
        format('(SELECT array_agg(replace(e, %L, %L) ORDER BY i) FROM unnest(%I) WITH ORDINALITY AS t(e, i))', src, dst, r.column_name)
      WHEN r.udt_name IN ('json', 'jsonb') THEN
        format('replace(%I::text, %L, %L)::%s', r.column_name, src, dst, r.udt_name)
      ELSE format('replace(%I, %L, %L)', r.column_name, src, dst)
    END;
    EXECUTE format('UPDATE public.%I SET %I = %s WHERE %I::text LIKE %L',
                   r.table_name, r.column_name, expr, r.column_name, '%' || src || '%');
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN RAISE NOTICE 'rewrote %.%: % rows', r.table_name, r.column_name, n; END IF;
  END LOOP;
END $$;
COMMIT;
