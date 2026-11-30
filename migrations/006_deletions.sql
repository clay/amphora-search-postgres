-- Deletes, remembered for a day, so a backfill or repair that read a document before it was deleted does not bring
-- it back: its writes check here, as they check written_at for a copy newer than their read.
CREATE TABLE IF NOT EXISTS search.deletions (
  table_name text NOT NULL,
  id text NOT NULL,
  deleted_at timestamptz NOT NULL,
  PRIMARY KEY (table_name, id)
);

CREATE INDEX IF NOT EXISTS deletions_table_name_deleted_at_idx ON search.deletions (table_name, deleted_at);
