-- Stored columns of search.authors, generated from the index's column declarations. Each holds exactly the
-- expression the translator would otherwise compute, so answers stay the same. Adding a stored column rewrites
-- the table once, under a lock that blocks writes until it is done.

ALTER TABLE search.authors
  ADD COLUMN IF NOT EXISTS f_name_tsv tsvector GENERATED ALWAYS AS (search.es_tsvector(doc->'name')) STORED;

CREATE INDEX IF NOT EXISTS authors_f_name_tsv_idx ON search.authors USING gin (f_name_tsv) WITH (gin_pending_list_limit = 64);

ANALYZE search.authors;
