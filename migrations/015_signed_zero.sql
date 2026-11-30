-- A double field's numbers as the doubles Elasticsearch keeps, now with the sign of zero: Java reads "-0.0", and a
-- negative value too small for a double ("-1e-400"), as -0.0, which Elasticsearch tells apart from 0 in a term and a
-- range (it orders -0.0 just below 0). The translator compares a zero by its sign, since Postgres's double precision
-- holds -0 but finds it equal to 0. A JSON number can't carry -0 into jsonb, so the sign comes from a string. Otherwise
-- as in migration 013: a value Java reads as infinite is left out. A document holding a negative zero gets it the next
-- time it is written, and a backfill rewrites them all. Stays IMMUTABLE and unable to raise: OFFSET 0 keeps the
-- strings that fail the number pattern from ever reaching the cast.
CREATE OR REPLACE FUNCTION search.es_doubles(value jsonb) RETURNS float8[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT CASE WHEN abs(n) * 2::numeric ^ 1075 <= 1 THEN (CASE WHEN negative THEN '-0' ELSE '0' END)::float8 ELSE n::float8 END
    FROM (
      SELECT (item #>> '{}')::numeric AS n, (item #>> '{}') ~ '^\s*-' AS negative
      FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(value) <> 'array' THEN jsonb_build_array(value)
        WHEN value @? 'strict $[*] ? (@.type() == "array")' THEN search.es_items(value)
        ELSE value END) AS item
      WHERE jsonb_typeof(item) = 'number'
        OR jsonb_typeof(item) = 'string' AND length(item #>> '{}') <= 1000
          AND (item #>> '{}') ~ '^\s*[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]{1,4})?\s*$'
      OFFSET 0) AS parsed
    WHERE abs(n) < 2::numeric ^ 1024 - 2::numeric ^ 970)
$$;
