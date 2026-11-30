-- The numbers an integer field indexes, as Elasticsearch 6.8 reads a byte, a short, an integer or a long: fractions
-- truncated toward zero, and only a value within the type's bounds. A byte or a short is truncated before its bounds
-- are checked (127.9 is the byte 127); an integer is checked as written, as the JSON parser checks it (2147483647.5 is
-- out of its range); a long by its whole part. A value out of bounds is left out, as Elasticsearch leaves it out under
-- ignore_malformed, and otherwise refuses the document holding it. The one-argument search.es_integers stays for stored
-- columns declared before this. Stays IMMUTABLE and unable to raise.
CREATE OR REPLACE FUNCTION search.es_integers(value jsonb, type text) RETURNS numeric[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT trunc(n) FROM unnest(search.es_numbers(value)) AS n
    WHERE CASE type
      WHEN 'byte' THEN trunc(n) BETWEEN -128 AND 127
      WHEN 'short' THEN trunc(n) BETWEEN -32768 AND 32767
      WHEN 'integer' THEN n BETWEEN -2147483648 AND 2147483647
      ELSE trunc(n) BETWEEN -9223372036854775808 AND 9223372036854775807
    END)
$$;
