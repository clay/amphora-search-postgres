-- Every word of the fields an index lists words of (`wordLists`, lib/lists.js): a text field's words and a keyword
-- field's values, so multi_match with fuzziness can correct a typo to the closest word a field holds. The migration
-- runner installs pg_trgm in this schema and gives each listed field its own trigram index when a site lists words.
CREATE TABLE IF NOT EXISTS search.words (
  index_name text NOT NULL,
  field text NOT NULL,
  word text NOT NULL,
  PRIMARY KEY (index_name, field, word)
);
