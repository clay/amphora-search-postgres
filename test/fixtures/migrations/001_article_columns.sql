-- Stored columns of search.articles, generated from the index's column declarations. Each holds exactly the
-- expression the translator would otherwise compute, so answers stay the same. Adding a stored column rewrites
-- the table once, under a lock that blocks writes until it is done.

ALTER TABLE search.articles
  ADD COLUMN IF NOT EXISTS f_date bigint GENERATED ALWAYS AS (((norm->>'date')::bigint)) STORED,
  ADD COLUMN IF NOT EXISTS f_publish_time bigint GENERATED ALWAYS AS (((norm->>'publishTime')::bigint)) STORED,
  ADD COLUMN IF NOT EXISTS f_site text GENERATED ALWAYS AS ((doc->>'site')) STORED,
  ADD COLUMN IF NOT EXISTS f_subsite text GENERATED ALWAYS AS ((doc->>'subsite')) STORED,
  ADD COLUMN IF NOT EXISTS f_canonical_url text GENERATED ALWAYS AS ((doc->>'canonicalUrl')) STORED,
  ADD COLUMN IF NOT EXISTS f_page_uri text GENERATED ALWAYS AS ((doc->>'pageUri')) STORED,
  ADD COLUMN IF NOT EXISTS f_tags text[] GENERATED ALWAYS AS (search.es_keywords(doc->'tags')) STORED,
  ADD COLUMN IF NOT EXISTS f_normalized_tags text[] GENERATED ALWAYS AS (search.es_keywords(doc->'normalizedTags')) STORED,
  ADD COLUMN IF NOT EXISTS f_syndicated_url text[] GENERATED ALWAYS AS (search.es_keywords(doc->'syndicatedUrl')) STORED,
  ADD COLUMN IF NOT EXISTS f_has_syndicated_url boolean GENERATED ALWAYS AS (search.es_exists(doc->'syndicatedUrl')) STORED,
  ADD COLUMN IF NOT EXISTS f_authors_normalized text[] GENERATED ALWAYS AS (search.es_keywords(norm->'authors.normalized')) STORED,
  ADD COLUMN IF NOT EXISTS f_secondary_attribution_normalized text[] GENERATED ALWAYS AS (search.es_keywords(norm->'secondaryAttribution.normalized')) STORED,
  ADD COLUMN IF NOT EXISTS f_crosspost text[] GENERATED ALWAYS AS (search.es_true_keys(doc->'crosspost')) STORED,
  ADD COLUMN IF NOT EXISTS f_feeds text[] GENERATED ALWAYS AS (search.es_true_keys(doc->'feeds')) STORED,
  ADD COLUMN IF NOT EXISTS f_code text GENERATED ALWAYS AS (search.es_keyword_up_to((doc->>'code'), 4)) STORED,
  ADD COLUMN IF NOT EXISTS f_codes text[] GENERATED ALWAYS AS (search.es_keywords_up_to(doc->'codes', 4)) STORED,
  ADD COLUMN IF NOT EXISTS f_has_codes boolean GENERATED ALWAYS AS ((cardinality(search.es_keywords_up_to(doc->'codes', 4)) > 0)) STORED,
  ADD COLUMN IF NOT EXISTS f_headline_tsv tsvector GENERATED ALWAYS AS (search.es_tsvector(doc->'headline')) STORED;

CREATE INDEX IF NOT EXISTS articles_f_date_idx ON search.articles (f_date DESC NULLS LAST, id);
CREATE INDEX IF NOT EXISTS articles_f_publish_time_idx ON search.articles (f_publish_time DESC NULLS LAST, id);
CREATE INDEX IF NOT EXISTS articles_f_site_idx ON search.articles (f_site);
CREATE INDEX IF NOT EXISTS articles_f_subsite_idx ON search.articles (f_subsite);
CREATE INDEX IF NOT EXISTS articles_f_canonical_url_idx ON search.articles (f_canonical_url);
CREATE INDEX IF NOT EXISTS articles_f_page_uri_idx ON search.articles (f_page_uri);
CREATE INDEX IF NOT EXISTS articles_f_tags_idx ON search.articles USING gin (f_tags) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_normalized_tags_idx ON search.articles USING gin (f_normalized_tags) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_syndicated_url_idx ON search.articles USING gin (f_syndicated_url) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_authors_normalized_idx ON search.articles USING gin (f_authors_normalized) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_secondary_attribution_normalized_idx ON search.articles USING gin (f_secondary_attribution_normalized) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_crosspost_idx ON search.articles USING gin (f_crosspost) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_feeds_idx ON search.articles USING gin (f_feeds) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_code_idx ON search.articles (f_code);
CREATE INDEX IF NOT EXISTS articles_f_codes_idx ON search.articles USING gin (f_codes) WITH (gin_pending_list_limit = 64);
CREATE INDEX IF NOT EXISTS articles_f_headline_tsv_idx ON search.articles USING gin (f_headline_tsv) WITH (gin_pending_list_limit = 64);

-- Indexed flags of search.articles: GIN indexes on the expression the translator emits for their true keys.
CREATE INDEX IF NOT EXISTS articles_feature_types_flags_idx ON search.articles USING gin (search.es_flags(doc->'featureTypes')) WITH (gin_pending_list_limit = 64);

ANALYZE search.articles;
