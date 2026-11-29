-- Helpers for reading a document the way Elasticsearch indexes it. Like the others, each is IMMUTABLE and cannot
-- raise, so it is safe inside an index or a stored column.

-- The values at a dotted path, as Elasticsearch flattens them: the walk goes through objects and through any arrays
-- on the way, so `authors.name` reads every author's name, and arrays at the end are flattened too. The values come
-- back as one array, in document order.
CREATE OR REPLACE FUNCTION search.es_values(value jsonb, path text[]) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  WITH RECURSIVE walk(item, depth, position) AS (
    SELECT value, 0, ARRAY[]::bigint[]
    UNION ALL
    SELECT next.item, next.depth, next.position
    FROM walk AS w
    CROSS JOIN LATERAL (
      SELECT element.item AS item, w.depth AS depth, w.position || element.ordinality AS position
      FROM jsonb_array_elements(CASE jsonb_typeof(w.item) WHEN 'array' THEN w.item END) WITH ORDINALITY AS element(item, ordinality)
      UNION ALL
      SELECT w.item -> path[w.depth + 1], w.depth + 1, w.position
      WHERE jsonb_typeof(w.item) = 'object' AND w.depth < cardinality(path)
    ) AS next
    WHERE next.item IS NOT NULL
  )
  SELECT COALESCE(jsonb_agg(item ORDER BY position), '[]'::jsonb) FROM walk
  WHERE depth = cardinality(path) AND jsonb_typeof(item) <> 'array'
$$;

-- The numbers Elasticsearch indexes for a numeric field: numbers, and the strings it coerces (`"5.0"` is 5), arrays
-- one level deep.
CREATE OR REPLACE FUNCTION search.es_numbers(value jsonb) RETURNS numeric[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT (item #>> '{}')::numeric
    FROM jsonb_array_elements(CASE jsonb_typeof(value) WHEN 'array' THEN value ELSE jsonb_build_array(value) END) AS item
    WHERE jsonb_typeof(item) = 'number'
      OR jsonb_typeof(item) = 'string' AND (item #>> '{}') ~ '^-?[0-9]+(\.[0-9]+)?$')
$$;
