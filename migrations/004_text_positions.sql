-- The full-text form of an analyzed field, like Elasticsearch's: each value of an array sits 100 positions after the
-- one before it (its position_increment_gap), so a phrase never matches across two values. IMMUTABLE and unable to
-- raise, like the other helpers, so stored columns can use it.
CREATE OR REPLACE FUNCTION search.es_tsvector(value jsonb) RETURNS tsvector
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  vector tsvector;
  item text;
BEGIN
  FOREACH item IN ARRAY search.es_keywords(value) LOOP
    -- `||` places the right side after the left's last position; the marker, never a word of any text, makes the gap.
    vector := CASE WHEN vector IS NULL THEN to_tsvector('simple', item)
      ELSE vector || '§:100'::tsvector || to_tsvector('simple', item) END;
  END LOOP;

  RETURN ts_delete(COALESCE(vector, ''::tsvector), '§');
END
$$;
