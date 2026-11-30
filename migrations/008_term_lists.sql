-- Lists the engine keeps for the indices that ask for them (lib/lists.js): every term of a `termLists` keyword
-- field, with how many documents hold it, so a prefix can expand to the terms it matches and more_like_this can weigh
-- a term by how rare it is. Triggers keep it current; a term no document holds any more stays listed and matches
-- nothing, and the repair job recounts.
CREATE TABLE IF NOT EXISTS search.terms (
  index_name text NOT NULL,
  field text NOT NULL,
  term text NOT NULL,
  documents integer NOT NULL DEFAULT 1,
  PRIMARY KEY (index_name, field, term)
);

CREATE INDEX IF NOT EXISTS terms_prefix_idx ON search.terms (index_name, field, term text_pattern_ops);

-- What the migration runner last set up for each index: the fields it lists and its trigger function's definition.
CREATE TABLE IF NOT EXISTS search.lists (
  index_name text PRIMARY KEY,
  terms text[] NOT NULL DEFAULT '{}',
  words text[] NOT NULL DEFAULT '{}',
  definition text NOT NULL DEFAULT ''
);
