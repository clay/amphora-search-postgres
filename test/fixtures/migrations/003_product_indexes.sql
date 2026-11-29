-- A site's own index on a single-valued field it filters by, on the expression the translator emits.
CREATE INDEX IF NOT EXISTS products_page_uri_idx ON search.products ((doc->>'pageUri'));
