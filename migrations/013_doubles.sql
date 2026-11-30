-- A double field's numbers as the doubles Elasticsearch keeps, compared as double precision, which Postgres orders
-- and tests for equality exactly. A value with more digits than a double holds reads as the nearest double, as Java
-- parses it and as a query's value reads (`"9007199254740993"` is 9007199254740992), so a term matches the value it
-- came from, and two values that round to the same double are one value, as in Elasticsearch. Stays IMMUTABLE and
-- unable to raise.

-- A value Java parses as infinite, from 2^1024 - 2^970 (halfway from the largest double to 2^1024), is left out, as
-- Elasticsearch refuses it; one it parses as zero, up to 2^-1075 (halfway from 0 to the smallest double), reads as 0.
-- Casting either to double precision would raise. Both bounds are exact: numeric multiplies and raises 2 to a positive
-- power exactly.
CREATE OR REPLACE FUNCTION search.es_doubles(value jsonb) RETURNS float8[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT (CASE WHEN abs(n) * 2::numeric ^ 1075 <= 1 THEN 0 ELSE n END)::float8
    FROM unnest(search.es_numbers(value)) AS n
    WHERE abs(n) < 2::numeric ^ 1024 - 2::numeric ^ 970)
$$;
