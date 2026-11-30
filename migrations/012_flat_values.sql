-- Elasticsearch flattens arrays inside arrays at any depth (`[["news"]]` indexes "news"; `[[{ "x": true }]]` indexes
-- x as true), and coerces the numeric strings Java parses, scientific notation included (`"1e3"` is 1000). These
-- replace the helpers that read one level of array and plain decimals. A value without a nested array, and a number
-- without an exponent, read the same as before, so stored columns and indexes keep their values; a document holding
-- one gets the new values the next time it is written, and a backfill rewrites them all. Each stays IMMUTABLE and
-- unable to raise.

-- A value's items as Elasticsearch flattens them: a scalar or object as itself, an array's items at any depth, in
-- document order.
CREATE OR REPLACE FUNCTION search.es_items(value jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN value IS NULL THEN '[]'::jsonb
    WHEN jsonb_typeof(value) <> 'array' THEN jsonb_build_array(value)
    WHEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(value) AS item WHERE jsonb_typeof(item) = 'array') THEN value
    ELSE (
      WITH RECURSIVE walk(item, position) AS (
        SELECT value, ARRAY[]::bigint[]
        UNION ALL
        SELECT element.item, w.position || element.ordinality
        FROM walk AS w
        CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(w.item) WHEN 'array' THEN w.item END)
          WITH ORDINALITY AS element(item, ordinality)
      )
      SELECT COALESCE(jsonb_agg(item ORDER BY position), '[]'::jsonb) FROM walk WHERE jsonb_typeof(item) <> 'array'
    )
  END
$$;

-- The keywords Elasticsearch indexes for a value: strings, numbers and booleans as text, from arrays at any depth. An
-- array without a nested one, nearly every array, is read directly; only one holding a nested array is flattened. The
-- check is strict: in lax mode a filter unwraps each array it tests, so `[["news"]]` would look flat.
CREATE OR REPLACE FUNCTION search.es_keywords(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'array' THEN ARRAY(
      SELECT CASE jsonb_typeof(item) WHEN 'string' THEN item #>> '{}' ELSE item::text END
      FROM jsonb_array_elements(CASE WHEN value @? 'strict $[*] ? (@.type() == "array")' THEN search.es_items(value) ELSE value END) AS item
      WHERE jsonb_typeof(item) IN ('string', 'number', 'boolean'))
    WHEN 'string' THEN ARRAY[value #>> '{}']
    WHEN 'number' THEN ARRAY[value::text]
    WHEN 'boolean' THEN ARRAY[value::text]
    ELSE ARRAY[]::text[]
  END
$$;

-- Whether Elasticsearch's `exists` matches a value: not null, not an array holding only nulls at any depth, not an
-- empty object.
CREATE OR REPLACE FUNCTION search.es_exists(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'null' THEN false
    WHEN 'array' THEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(CASE WHEN value @? 'strict $[*] ? (@.type() == "array")' THEN search.es_items(value) ELSE value END) AS item
      WHERE jsonb_typeof(item) <> 'null')
    WHEN 'object' THEN value <> '{}'::jsonb
    ELSE value IS NOT NULL
  END
$$;

-- The numbers Elasticsearch indexes for a numeric field: numbers, and the strings it coerces (`"5.0"`, `" 1e3 "`,
-- `"+5"`, `".5"`), from arrays at any depth. A string is kept to 1,000 characters and its exponent to four digits, which
-- numeric holds without raising; no real number needs more.
CREATE OR REPLACE FUNCTION search.es_numbers(value jsonb) RETURNS numeric[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT (item #>> '{}')::numeric
    FROM jsonb_array_elements(CASE
      WHEN jsonb_typeof(value) <> 'array' THEN jsonb_build_array(value)
      WHEN value @? 'strict $[*] ? (@.type() == "array")' THEN search.es_items(value)
      ELSE value END) AS item
    WHERE jsonb_typeof(item) = 'number'
      OR jsonb_typeof(item) = 'string' AND length(item #>> '{}') <= 1000
        AND (item #>> '{}') ~ '^\s*[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]{1,4})?\s*$')
$$;

-- Whether a boolean field's value indexes true, as Elasticsearch reads it: true or "true", alone or in arrays at any
-- depth. Containment answers the usual value; only an array without one at its top level is read through es_keywords.
CREATE OR REPLACE FUNCTION search.es_true(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT value @> 'true'::jsonb OR value @> '"true"'::jsonb
    OR jsonb_typeof(value) = 'array' AND 'true' = ANY(search.es_keywords(value))
$$;

-- The true keys of a flag object, and of each object in an array of objects at any depth (`[[{ "x": true }]]`), as
-- Elasticsearch flattens them. An index's `indexedFlags` are queried, and indexed by a GIN index columnsMigration
-- writes, through this expression.
CREATE OR REPLACE FUNCTION search.es_flags(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT DISTINCT e.key
    FROM jsonb_array_elements(CASE jsonb_typeof(value)
        WHEN 'object' THEN jsonb_build_array(value)
        WHEN 'array' THEN CASE WHEN value @? 'strict $[*] ? (@.type() == "array")' THEN search.es_items(value) ELSE value END
        ELSE '[]'::jsonb
      END) AS o,
      jsonb_each(CASE jsonb_typeof(o) WHEN 'object' THEN o ELSE '{}'::jsonb END) AS e
    WHERE search.es_true(e.value)
    ORDER BY e.key)
$$;

-- The keys of a flag object that `term: { "field.key": true }` matches: the value is true or "true", or an array at any
-- depth holding one.
CREATE OR REPLACE FUNCTION search.es_true_keys(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'object' THEN ARRAY(SELECT e.key FROM jsonb_each(value) AS e WHERE search.es_true(e.value) ORDER BY e.key)
    ELSE ARRAY[]::text[]
  END
$$;
