-- Whether a value holds anything Elasticsearch indexes: a scalar that isn't null (an empty string counts), or such a
-- scalar anywhere inside an array or object. `exists` on an object, or on a field under a dynamic object, reads this:
-- an object holding only nulls or empty objects has nothing indexed beneath it.
CREATE OR REPLACE FUNCTION search.es_has_value(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'null' THEN false
    WHEN 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(value) AS item WHERE search.es_has_value(item))
    WHEN 'object' THEN EXISTS (SELECT 1 FROM jsonb_each(value) AS e WHERE search.es_has_value(e.value))
    ELSE value IS NOT NULL
  END
$$;
