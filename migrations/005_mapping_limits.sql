-- Helpers for mapping options that change what Elasticsearch indexes. IMMUTABLE and unable to raise, like the others.

-- A string's length as Elasticsearch measures it for ignore_above: in UTF-16 units, so a character beyond U+FFFF
-- (most emoji) counts twice.
CREATE OR REPLACE FUNCTION search.es_length(value text) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT char_length(value) + char_length(regexp_replace(value, '[\u0001-\uffff]', '', 'g'))
$$;

-- The keywords a field with ignore_above indexes: longer values stay in _source, unindexed.
CREATE OR REPLACE FUNCTION search.es_keywords_up_to(value jsonb, longest integer) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(SELECT k FROM unnest(search.es_keywords(value)) AS k WHERE search.es_length(k) <= longest)
$$;

-- One keyword of a single-valued field with ignore_above, or NULL when Elasticsearch leaves it unindexed.
CREATE OR REPLACE FUNCTION search.es_keyword_up_to(value text, longest integer) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN search.es_length(value) <= longest THEN value END
$$;

-- The numbers an integer field indexes: Elasticsearch truncates fractions toward zero (5.7 is 5, -5.7 is -5).
CREATE OR REPLACE FUNCTION search.es_integers(value jsonb) RETURNS numeric[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY(SELECT trunc(n) FROM unnest(search.es_numbers(value)) AS n)
$$;
