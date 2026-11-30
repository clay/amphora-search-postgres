-- The true keys of a flag object as Elasticsearch flattens it: an object's keys whose value is true or "true" (or an
-- array holding one), and the same for each object of an array of objects (`[{ "x": true }]`). An index's
-- `indexedFlags` are queried, and indexed by a GIN index columnsMigration writes, through this expression.
CREATE OR REPLACE FUNCTION search.es_flags(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT DISTINCT e.key
    FROM jsonb_array_elements(CASE jsonb_typeof(value) WHEN 'array' THEN value WHEN 'object' THEN jsonb_build_array(value)
      ELSE '[]'::jsonb END) AS o,
      jsonb_each(CASE jsonb_typeof(o) WHEN 'object' THEN o ELSE '{}'::jsonb END) AS e
    WHERE e.value @> 'true'::jsonb OR e.value @> '"true"'::jsonb
    ORDER BY e.key)
$$;
