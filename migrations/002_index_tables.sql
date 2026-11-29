-- One table per Elasticsearch index, holding exactly what Elasticsearch stores. The migration runner calls this for
-- every index the site lists, so a new index gets its table on the next run.
-- id: the Elasticsearch _id. doc: the _source. norm: dates as epoch milliseconds and normalized keywords, computed by
-- the writer from the index's mapping. written_at: the last write, for repairs.

CREATE OR REPLACE FUNCTION search.create_index_table(name text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('CREATE TABLE IF NOT EXISTS search.%I (
    id text PRIMARY KEY,
    doc jsonb NOT NULL,
    norm jsonb NOT NULL DEFAULT ''{}''::jsonb,
    written_at timestamptz NOT NULL DEFAULT now()
  )', name);
  EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON search.%I (written_at)', name || '_written_at_idx', name);
END
$$;
