-- A flags column's true keys, now also from an array of objects at any depth (`[{ "news": true }]`), as
-- Elasticsearch flattens it and search.es_flags reads it, so a stored flags column answers `term: { "flags.news": true }`
-- as the containment on `doc` it replaces does. A flag object reads as before. A document holding such an array gets
-- its keys the next time it is written, and a backfill rewrites them all.
CREATE OR REPLACE FUNCTION search.es_true_keys(value jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT search.es_flags(value)
$$;
