-- A GIN index keeps new entries in a pending list, up to 4 MB by default, and every search through the index reads
-- the whole list, checking each entry against every value it asks for; after a backfill the list sits full, and a
-- search for many tags can spend most of its time there. This keeps every GIN index in the search schema at the 64 kB
-- minimum, so writes still batch while a search reads at most that, and moves what is pending into the index now.
-- The indexes columnsMigration writes carry the setting; a site migration can call this again for indexes it writes
-- by hand.
CREATE OR REPLACE FUNCTION search.limit_gin_pending_lists() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  idx record;
  done integer := 0;
BEGIN
  FOR idx IN
    SELECT c.oid::regclass AS name
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_am AS a ON a.oid = c.relam
    WHERE n.nspname = 'search' AND c.relkind = 'i' AND a.amname = 'gin'
      AND NOT coalesce(c.reloptions @> ARRAY['gin_pending_list_limit=64'], false)
  LOOP
    EXECUTE format('ALTER INDEX %s SET (gin_pending_list_limit = 64)', idx.name);
    PERFORM gin_clean_pending_list(idx.name);
    done := done + 1;
  END LOOP;

  RETURN done;
END;
$$;

SELECT search.limit_gin_pending_lists();
