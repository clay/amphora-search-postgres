-- The engine's schema and the SQL helpers its queries, stored columns and indexes share.
-- Every helper is IMMUTABLE and cannot raise, so it is safe inside an index or a stored column.

CREATE SCHEMA IF NOT EXISTS search;

-- The keywords Elasticsearch indexes for a value: strings, numbers and booleans as text, arrays one level deep.
CREATE OR REPLACE FUNCTION search.es_keywords(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'array' THEN ARRAY(
      SELECT CASE jsonb_typeof(item) WHEN 'string' THEN item #>> '{}' ELSE item::text END
      FROM jsonb_array_elements(value) AS item
      WHERE jsonb_typeof(item) IN ('string', 'number', 'boolean'))
    WHEN 'string' THEN ARRAY[value #>> '{}']
    WHEN 'number' THEN ARRAY[value::text]
    WHEN 'boolean' THEN ARRAY[value::text]
    ELSE ARRAY[]::text[]
  END
$$;

-- Whether Elasticsearch's `exists` matches a value: not null, not an empty or all-null array, not an empty object.
CREATE OR REPLACE FUNCTION search.es_exists(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'null' THEN false
    WHEN 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(value) AS item WHERE jsonb_typeof(item) <> 'null')
    WHEN 'object' THEN value <> '{}'::jsonb
    ELSE value IS NOT NULL
  END
$$;

-- The text an analyzed field holds, array elements joined, for full-text matching.
CREATE OR REPLACE FUNCTION search.es_text(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT array_to_string(search.es_keywords(value), ' ')
$$;

-- The keys of a flag object that `term: { "field.key": true }` matches, as `doc @> {"field": {"key": true}}`
-- (or "true") does: the value is true or "true", or an array holding one.
CREATE OR REPLACE FUNCTION search.es_true_keys(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'object' THEN ARRAY(
      SELECT e.key FROM jsonb_each(value) AS e
      WHERE e.value @> 'true'::jsonb OR e.value @> '"true"'::jsonb
      ORDER BY e.key)
    ELSE ARRAY[]::text[]
  END
$$;
