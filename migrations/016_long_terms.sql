-- The listed fields that have held a term too long to list. Postgres can't fit a B-tree entry much past 2,700 bytes,
-- so search.terms and search.words leave out a term or word over 2,000 bytes, rather than fail the write holding it,
-- and the lists' trigger notes the field here. A prefix on a noted field is refused, so Elasticsearch answers it,
-- since its listed terms may not be all it holds; a repair's recount clears a field that no longer holds one.
CREATE TABLE IF NOT EXISTS search.long_terms (
  index_name text NOT NULL,
  field text NOT NULL,
  PRIMARY KEY (index_name, field)
);
