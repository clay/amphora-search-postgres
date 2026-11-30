# amphora-search-postgres

A Postgres read model for [Clay](https://github.com/clay). It copies every write [amphora-search](https://github.com/clay/amphora-search) sends to Elasticsearch into Postgres, answers the same Elasticsearch queries from Postgres, and lets a Clay install move its reads over one index, or one component, at a time, until Elasticsearch can be turned off.

A Clay install that uses amphora-search can:

1. install this package;
2. point it at its Postgres and its own index mappings;
3. copy every Elasticsearch write;
4. compare the two backends' answers on real traffic;
5. move reads over one index or component at a time;
6. turn Elasticsearch off.

Nothing in the package is specific to one site: the site passes in its indices, mappings, Postgres settings, migrations, switches and logger.

## Status

Pre-release (0.1.0). It is not published to npm yet, and the API can still change before 1.0.

## Requirements

- Node 26.12.1 or newer
- Postgres 12 or newer (stored generated columns); the tests run on Postgres 18
- amphora-search, whose `elastic` service the engine wraps

## Install

Until it is published, install it from GitHub:

```bash
npm install github:clay/amphora-search-postgres
```

Once it is on npm:

```bash
npm install amphora-search-postgres
```

## How it works

- **Copy.** `engine.install(amphoraSearch.elastic)` wraps the four write methods every Elasticsearch writer goes through (`put`, `update`, `batch`, `del`). While the `write` switch is on, each write is copied to Postgres after Elasticsearch answers, and copies of one document land in the order its writes were called, whichever answer comes back first. The caller still gets Elasticsearch's result or error, and a failed copy never reaches it.
- **Store.** Each Elasticsearch index gets one table in a `search` schema: `id`, `doc` (exactly the `_source`), `norm` (dates as epoch milliseconds and normalized keywords, computed from the mapping) and `written_at`.
- **Translate.** Elasticsearch 6 query DSL is translated to SQL following the index's mapping. Shapes Postgres can't answer the same way are refused with a reason, never guessed at.
- **Route.** Every query goes one of three ways, chosen per caller (the component that asked), then per index, then by default:
  - `es`: Elasticsearch answers.
  - `shadow`: Elasticsearch answers; for a sample, Postgres answers too, after Elasticsearch and off the request path, and the two answers are compared and logged.
  - `pg`: Postgres answers; a refusal or an error falls back to Elasticsearch.
- **Repair.** Backfills and hourly repairs rebuild documents from the site's own data, not from Elasticsearch, so the copy doesn't inherit Elasticsearch's gaps; an index without a source is copied from Elasticsearch's own records. They never replace a copy a live write stored after they read their source, nor bring back a document deleted since: deletes are remembered for a day in `search.deletions`. Repairs also recount how many documents hold each listed term.

Every switch is off until the site turns it on, and with every switch off the engine does nothing: no tables, no connections, no change to any query.

## Quick start

```js
const path = require('path');
const amphoraSearch = require('amphora-search');
const searchPostgres = require('amphora-search-postgres');

const mappings = searchPostgres.readMappings(path.join(__dirname, 'search', 'mappings'));

const engine = searchPostgres.create({
  pg: { connectionString: process.env.SEARCH_DATABASE_URL, readPool: 5, writePool: 3, readTimeoutMs: 1000 },
  prefix: process.env.ELASTIC_PREFIX,
  indices: {
    articles: {
      mapping: mappings.articles,
      singleValued: ['site', 'canonicalUrl'],
      columns: ['date', 'site', 'canonicalUrl', 'tags', { field: 'feeds', as: 'flags' }]
    },
    authors: { mapping: mappings.authors, columns: ['name'] }
  },
  migrations: path.join(__dirname, 'search', 'postgres-migrations'), // the site's own, after the package's
  settings: () => readSwitches(),                                     // an env var, a feature flag, Redis: the site decides
  log: (level, message, data) => logger[level](message, data)
});

// Copy every Elasticsearch write.
engine.install(amphoraSearch.elastic);
engine.settings.refresh();
engine.startRepairs();

// Admin routes, for the people testing the move.
app.use(engine.adminRouter({ allow: req => isAdmin(req) }));
```

The site's query helper hands each query to the engine. It calls `route` before its first `await`, so the stack still shows which component asked:

```js
async function search(query, { total = true } = {}) {
  const route = engine.route('search', query, { total });
  const es = () => client.search(query);

  return route ? engine.search(route, query, es) : es();
}

function count(query) {
  const route = engine.route('count', query);
  const es = () => client.count(query);

  return route ? engine.count(route, query, es) : es();
}

function getDocuments(index, ids, fields) {
  const request = { index, ids, fields };
  const route = engine.route('mget', request);
  const es = () => client.mget({ index, body: { ids } });

  return route ? engine.mget(route, request, es) : es();
}
```

## API

### `create(options)`

Builds one engine. Nothing is shared between two engines in one process.

| Option | What it is |
|---|---|
| `indices` | Index name (without prefix) → index options, below. Only these indices are copied, each into `search.<name>` with `-` as `_`. Two names that would share a table are refused, and so is a name over 48 characters, since Postgres keeps only 63 bytes of a name and would cut the names built from its table short, and any name that would make a table or index share its name with another the package builds in the `search` schema (an index named `articles_written_at_idx` beside `articles`), since Postgres names tables and indexes from one set. |
| `prefix` | The prefix amphora-search puts before index names (its `ELASTIC_PREFIX`). |
| `pg` | Postgres: `connectionString` or `host`, `port`, `user`, `password`, `database`, `ssl`; `readPool` (5) and `writePool` (3) connections; `readTimeoutMs` (1000, the default when the switch names none) and `writeTimeoutMs` (5000); `applicationName`; `driver`, a module shaped like `pg`. |
| `migrations` | A folder, or a list of folders, of the site's own migrations. |
| `settings` | The switches: a function returning the value (or a Promise of it), or a fixed value. Read again every 30 seconds. |
| `caller` | How to name callers: `{ components, skip, frames }` (see [Callers](#callers)). |
| `timeSlack` | Time field → milliseconds two copies may differ by and still count as equal. Default `{ publishTime: 600000 }`. |
| `elasticsearch` | `() => client`, the Elasticsearch client for parity reports and comparisons. Default: the client of the service passed to `install`. |
| `log` | `(level, message, data)`. Nothing is logged without one. |

### Index options

| Option | What it is |
|---|---|
| `mapping` | The index's Elasticsearch mapping, as amphora-search reads it (`{ settings, _doc: { dynamic, properties } }`). `readMappings(dir)` reads a folder of them. |
| `singleValued` | Keyword fields that never hold an array. They are compared as plain text, so an index on `doc->>'field'` (or a stored column) serves them. |
| `multiValuedDates` | Date fields that can hold several dates. The writer keeps every date and queries read them all. Other date fields keep their first date, which an index or a stored column can serve; the writer logs and counts (`severalDates`) any document where such a field holds several. |
| `columns` | Stored columns (see [Stored columns](#stored-columns)). |
| `arrayPrefix` | `false` refuses `prefix` queries on multi-valued keyword fields, which no index serves on a big table, so Elasticsearch keeps answering them (unless the field's terms are listed, below). |
| `termLists` | Top-level keyword fields whose terms the engine lists in `search.terms`, with how many documents hold each. A `prefix` on one expands to the listed terms it matches, which the field's index then finds; `more_like_this` weighs its terms by how rare they are. |
| `wordLists` | Text and keyword fields whose words (a keyword field's whole values) the engine lists in `search.words`, for `multi_match` with typo correction. The engine installs `pg_trgm` in the `search` schema for these. |
| `indexedFlags` | Top-level flag objects queried by their true keys through a GIN index on the expression (written by `columnsMigration`), with no stored column and no table rewrite. |
| `dateField` | The date field that orders documents newest first, for parity reports. Default `date` when the mapping has one. |
| `source` | The site's document builder, for backfills and repairs (see [Sources](#sources)). |

### The engine

| Method | What it does |
|---|---|
| `install(elastic)` | Wraps amphora-search's `elastic` service so its writes are copied while the `write` switch is on. |
| `route(op, query, { caller, total })` | How one query runs: `null` to call Elasticsearch directly, or a route for `search`, `count` or `mget`. `total: false` tells Postgres the caller never reads `hits.total`, so it can skip counting. |
| `search(route, query, es)`, `count(route, query, es)`, `mget(route, request, es)` | Run a routed query; `es` is `() => Promise` of Elasticsearch's answer. |
| `translate(query)`, `translateCount(query)`, `check(query, op)` | The SQL for a request, or whether it would be refused and why. |
| `reader.search(query, { total })`, `reader.count(query)`, `reader.mget(index, ids, fields)` | Answer from Postgres directly, in Elasticsearch 6's shapes. |
| `reader.explain(query)` | The plan Postgres runs a search with, under `EXPLAIN (ANALYZE, BUFFERS)`: the search runs for real, read-only. |
| `compare({ op, query, total, explain })` | Runs one request on both backends and compares the answers; `explain: true` adds the plan Postgres ran the search with. |
| `parity(index, { sample })` | Counts both sides and compares the newest documents of each. |
| `backfill(index, { source, since, until, limit })` | Fills an index's table from its source; an index without one, or `source: 'elasticsearch'`, is copied from Elasticsearch's own records, then rows Elasticsearch doesn't have are removed. The copy notes the time and refreshes the index first, so it sees every write Elasticsearch acknowledged before then, and it never overwrites or removes a row a live write reached since. |
| `startRepairs()` | Starts the hourly repair timer; each tick does nothing unless the `reconcile` switch is on. |
| `repair.runOnce({ lookbackHours })` | One repair run now. |
| `migrate()` | Applies pending migrations and makes every index's table. |
| `columnsMigration(index)` | The migration that adds an index's declared columns. |
| `checkColumns()` | Each declared column checked against the site's migrations: a list of problems, empty when they match. |
| `adminRouter({ allow, override, basePath })` | Admin routes as one middleware (see [Admin routes](#admin-routes)). |
| `status()` | Switches, counters, migrations and table sizes. |
| `end()` | Stops the repair timer and closes the pools. |

The package also exports `readMappings(dir)`, `normalizeSettings(value)`, `Refusal` (the error a refused query throws, with a stable `reason`) and `clay`, helpers for building sources from Clay's own tables.

### Switches

The site's `settings` function returns this shape; every key is optional and anything missing or malformed is off.

```json
{
  "census": 0.01,
  "write": true,
  "reconcile": true,
  "read": { "default": "es", "indices": { "authors": "shadow" }, "callers": { "article-list": "pg" } },
  "shadowSample": 0.05,
  "readTimeoutMs": 1000,
  "compareIgnoreFields": []
}
```

| Key | What it does |
|---|---|
| `census` | Share of queries whose shape is logged, with whether Postgres could answer it. |
| `write` | Copy every Elasticsearch write (this creates the tables). |
| `reconcile` | Hourly repairs, and the admin backfill. |
| `read` | `es`, `shadow` or `pg`: per caller, then per index, then the default. |
| `shadowSample` | Share of shadow-routed queries that Postgres answers too. Default 0.05. |
| `readTimeoutMs` | Statement timeout for reads, at most 10 seconds. |
| `compareIgnoreFields` | Top-level `_source` fields comparisons set aside, for test environments whose Elasticsearch documents were rewritten when they were copied. Leave it empty in production. |

Keys the engine doesn't know are left for the site.

### Stored columns

Filtering on a field inside `doc` makes Postgres unpack every row it checks, and it can only guess how many rows match. A stored column is read in place and has real statistics. Each index declares its busiest fields, and the package works out each column's SQL: exactly the expression the translator would otherwise compute, so answers can't change.

```js
columns: [
  'date',                                               // a date: epoch milliseconds, newest first
  'site',                                               // a single-valued keyword: text
  'tags',                                               // a keyword: text[]
  'wordCount',                                          // a number: numeric[] for an integer type, truncated; float8[] for a double
  { field: 'authors.normalized', column: 'f_authors' }, // a normalized subfield, with a chosen column name
  'headline',                                           // a text field: its full-text form, for phrase lookups
  { field: 'syndicatedUrl', as: 'exists' },             // whether a field has a value
  { field: 'feeds', as: 'flags' }                       // the keys of a flag object that are true, objects in arrays too
]
```

To add them, save the generated migration among the site's migrations (adding a stored column rewrites the table once, under a lock that blocks writes until it is done). With the engine exported from `search/engine.js`:

```bash
node -e "process.stdout.write(require('./search/engine').columnsMigration('articles'))" > search/postgres-migrations/003_article_columns.sql
```

The generated migration also adds one index per column; indexes don't change answers, so the site can tune them. A column name, chosen or built from the field, must fit in the 63 bytes Postgres keeps of a name, and an index name that wouldn't fit ends in a hash of the whole name instead, so two never become one. Then keep a test like this, which fails when a declaration and its migration drift apart:

```js
it('stores exactly what the translator would compute', () => {
  expect(engine.checkColumns()).to.eql([]);
});
```

### Migrations

Migrations run in the app, behind a Postgres advisory lock, once something needs the tables. There are two namespaces, recorded apart, so a package upgrade never collides with a site's own migrations:

- the package's (`search.package_migrations`): the SQL helpers, the table every index gets, `search.deletions`, which backfills and repairs check before they write, and the term and word lists (`search.terms`, `search.words`). Every GIN index in the schema keeps a 64 kB pending list, so a search never reads a long backlog of unmerged entries; `search.limit_gin_pending_lists()` sets it on indexes a site writes by hand. After the tables, the runner keeps each index's list triggers in step with its `termLists` and `wordLists`, filling a newly listed field once, and installs `pg_trgm` in the `search` schema when an index lists words (it stops with a clear error if `pg_trgm` lives in another schema);
- the site's (`search.schema_migrations`): stored columns, indexes, anything else.

Every index in `indices` gets its table between the two. Files are named `NNN_name.sql` and run in order, each once, with a checksum: never edit an applied file, add a new one. A file whose first line is `-- no-transaction` runs statement by statement outside a transaction, for `CREATE INDEX CONCURRENTLY` on filled tables.

### Sources

Backfills and repairs build documents from the site's own data with the same steps its indexing handlers run. Each index can pass a `source`:

```js
source: {
  // One page of documents after a cursor. `next` is null after the last page.
  async documents({ client, after, since, until }) {
    return {
      items: [{ id, doc }, { id, error: 'no url' }, { id, skipped: true }],
      next: 'cursor for the next page',
      read: 200 // how many source records this page covered, for `limit`
    };
  },
  // For repairs: the ids among these stored rows whose source is gone.
  async gone({ client, rows }) {
    return ids;
  },
  sweepFields: ['pageUri'] // the fields `gone` reads from each stored row; default the whole document
}
```

`client` is a dedicated connection to the engine's database, and `after` is null for the first page. `searchPostgres.clay` has helpers for Clay's tables as amphora-storage-postgres keeps them:

- `clay.publishedPages(client, { after, since, until, limit })`: published pages in id order, each with its `@published` data;
- `clay.pageRefs(data)`: the component refs in a page's data;
- `clay.componentRows(client, name, ids)`: rows of one component's table;
- `clay.unpublishedSweep(field)`: a `gone` (and `sweepFields`) for documents whose `field` names a page that is no longer published.

### Callers

Each query is labelled with the code that made it, so switches and counters can be per component. The first `components/<name>/` frame on the stack wins. Other callers are named by the site's own patterns, and frames the site skips (its query helper) are never the caller:

```js
caller: {
  skip: [/[\\/]services[\\/]server[\\/]query(\.js)?:/],
  frames: [{ pattern: /[\\/]services[\\/][a-z-]+[\\/]([\w.-]+?)(?:\.js)?:\d+:\d+/, label: 'service' }]
}
```

A caller can also be passed in: `engine.route('search', query, { caller: 'homepage' })`.

### Admin routes

`engine.adminRouter({ allow, override, basePath })` returns one middleware with these routes, all POST so a site's auth that guards writes guards them too:

| Route | What it does |
|---|---|
| `status` | Switches, migrations, table sizes, copy and shadow counters. |
| `census` | Query shapes this process has logged, busiest first. |
| `migrate` | Applies pending migrations. |
| `backfill?index=&source=&since=&until=&limit=` | Starts a backfill job from the index's source, or from Elasticsearch (`source=elasticsearch`, or an index without a source). |
| `parity?index=&sample=` | Starts a parity report job. |
| `reconcile?lookbackHours=` | Starts one repair run. |
| `job` | The current or last job. |
| `compare` | `{ op, query, total, explain }` on both backends, with the SQL; `explain: true` adds the plan Postgres ran it with. |
| `compare-batch` | `{ requests: [...] }`, up to 200. |
| `override` | Only when the site passes `override(value, ttlMs)`: switches every process reads for a while, `{ settings, hours }`; `{}` clears them. |

`allow(req, action)` decides who may call each route: `true` to serve it, a status code to answer with (404 hides the routes), anything else 403. Table work is refused while no switch needs the tables. `basePath` defaults to `/_search-read`.

## Standard pieces

What every install that adopts the package gets the same way:

- **One table per index** in a `search` schema: `id`, `doc` (the exact `_source`), `norm` and `written_at`. Parity with Elasticsearch is exact, and no field list has to be kept in step.
- **Stored columns declared, not hand-written,** each defined as the expression the translator would compute, with a check that every declaration matches its migration.
- **Two migration namespaces,** the package's and the site's, recorded separately.
- **The same switch shape everywhere** (`write`, `reconcile`, `read` by index and by caller, `shadowSample`, `readTimeoutMs`), with where the value comes from left to each site.
- **Refusals with reasons** for what Postgres doesn't do the same way, so those calls stay on Elasticsearch until a site decides what serves them.
- **Shadow comparisons, a census, parity reports, repairs and backfills**, with the site supplying how documents are built.
- **The known differences below**, so a team knows what to expect before it moves.

## What the translator answers

`bool` (`must`, `filter`, `should`, `must_not`, `minimum_should_match`), `term`, `terms`, `match` and `match_phrase` (exact on keywords, full text on text fields), `prefix`, `exists`, `wildcard: "*"`, `range` with date math, `ids`, `match_all`, `constant_score`, filter-weight `function_score`, `more_like_this` on one keyword field, and `multi_match` (`best_fields` over word-listed fields, exact or with `fuzziness: AUTO` and `max_expansions: 1`); sorts, `from`/`size`, `search_after` and `_source` filtering. It follows Elasticsearch 6 where Postgres would otherwise differ:

- A field the mapping leaves out (`dynamic: false`), or one inside a disabled object (`enabled: false`), matches nothing, even when it is in the document. A field under a dynamic object that the mapping doesn't list answers `exists`, and a term of true or false as the boolean field Elasticsearch maps a JSON boolean to; any other term on it is refused, since Elasticsearch maps such a field from the first value it sees (a string as text or a date, a number as a long or a float).
- Keywords match exactly and case-sensitively; a scalar and an array both match; booleans match `true` and `"true"` (and `false` also matches `""`, which Elasticsearch reads as false), and sort as Elasticsearch's 1 and 0, in `hit.sort` and `search_after` too.
- Normalized keywords (`asciifolding`, `lowercase`, `uppercase`, and the built-in `lowercase` normalizer), whether a subfield or a field with its own normalizer, are normalized at write time, and query values the same way, changing case one code point at a time as Lucene does (`ΟΣ` lowers to `οσ`, `ß` stays `ß` in uppercase) and folding by Lucene's own ASCIIFoldingFilter table, so a Greek or Cyrillic letter keeps its accent; a normalizer with other filters, or one the settings don't define, is refused.
- A keyword longer than its field's `ignore_above` (counted in UTF-16 units, as Java counts) stays unindexed, as Elasticsearch leaves it: no query matches it, `exists` doesn't count it, and it sorts as missing.
- A path through arrays of objects (`authors.name` over `authors: [{ name }]`) reads every object's value, as Elasticsearch flattens them, and a boolean or a flag also matches inside an array (`[true]`).
- A field alias (`type: alias`) is read as the field its `path` names, as Elasticsearch runs every query on it, and `exists` on an object counts the fields its aliases name, as Elasticsearch's does.
- `exists` on an `ip`, a range, a `completion` or a `token_count` field matches a value present, as Elasticsearch 6.8 notes them (a `token_count` only with doc values), and on a `binary` field only when it is stored or keeps doc values, which by default it doesn't. Other queries on these types are refused.
- `exists` on a number matches a value read as a number, so one Elasticsearch couldn't parse and left out under `ignore_malformed` (on the field or as the index's default, which reaches numbers, dates, `ip` and geo fields only) doesn't count; a date counts the dates the writer reads. Where the engine can't tell a malformed value from a good one (an `ip`, a geo field, a date in a format it doesn't read, all with `ignore_malformed`), `exists` is refused.
- Numeric fields compare as numbers, counting the strings Elasticsearch coerces (`"5.0"` is 5). An integer type (`long`, `integer`, `short`, `byte`) truncates fractions as Elasticsearch indexes them (`5.7` is 5, `-5.7` is -5) and leaves out a value beyond its bounds (a byte's 128), which Elasticsearch leaves out under `ignore_malformed` and otherwise refuses; a query value Elasticsearch answers with an error (beyond an integer's range on a byte, short or integer field, beyond a long's on a long) is refused. A number field with `coerce: false` that also ignores malformed values is refused, since Elasticsearch then leaves out strings (and an integer type's fractions) that the engine would read. An `avg` sort rounds to a whole number as Elasticsearch does. A `double` compares as the doubles Elasticsearch keeps, in the document as in the query: a value with more digits than a double holds is the nearest double (`"9007199254740993"` is 9007199254740992), and `"-0.0"` is negative zero, which a term or a range bound at zero tells apart from 0, as Elasticsearch does (a JSON -0 is 0 by the time it is written). `float`, `half_float` and `scaled_float` fields, whose values Elasticsearch rounds further, are refused.
- A `should` in filter context, or in a `bool` with no `must` or `filter`, needs one match; a `bool` with no `must` or `filter` needs one even when `minimum_should_match` works out to 0.
- A `bool` with only `must_not` clauses matches every other document, or none with `adjust_pure_negative: false`.
- A date `term` covers the precision its value gives, as Elasticsearch runs it as a range: `2026-11-25` matches that whole day, `now/d` today.
- Date math rounds as Elasticsearch does (`gte` and `lt` down, `gt` and `lte` up) in UTC or a fixed offset; a `gt` or `lte` date that leaves out its time means its last millisecond, and adding months stops at the month's last day.
- Dates are read with the query's `format`, else the field's mapping format, and a number is read as its text. An epoch value with a time zone other than UTC is refused, as Elasticsearch refuses it.
- A number field with several values matches a range when one value is within every bound, and sorts by its values as the sort's `mode` says (the smallest ascending, the largest descending, by default).
- `exists` matches any value but null and empty arrays, including text with no words, and a `range` with no bounds matches the documents holding a value.
- A phrase matches within one value of an array, never across two, as Elasticsearch's position gap between values keeps them apart.
- Missing values sort last in both directions, with Elasticsearch's stand-in sort values (Long.MAX or Long.MIN for a date, a boolean or an integer type, `"Infinity"` or `"-Infinity"` for a double); keywords sort byte by byte.
- `search_after` is strictly after the cursor, so ties at the cursor are skipped.
- `more_like_this` takes the like documents' and texts' terms that pass `min_term_freq` and `min_doc_freq`, keeps the rarest `max_query_terms` (tf-idf, as Elasticsearch ranks them), needs `minimum_should_match` of them in common (30% by default, at least one), leaves the like documents out unless `include`, and scores each match by its shared terms' BM25 idf. When results sort by that score and the caller skips the count, it first scores only the documents sharing a rarer term, as Elasticsearch's MaxScore does, and keeps that page when it is exact.
- `multi_match` matches a keyword field's whole value and a text field's words, every word in one field with `minimum_should_match: 100%`; with fuzziness, a word a field doesn't hold becomes the closest word it does, within the edits `AUTO` allows, chosen as Lucene does. A word with an apostrophe matches as a phrase of its parts, as Elasticsearch keeps it whole.
- A should clause adds its own score times its boost, and a search sorted by a field computes no score, as Elasticsearch returns none.
- A `function_score`'s own `boost` multiplies its query's score, never its functions' (so `boost_mode: replace` ignores it), before `min_score` is tested.
- `hits.total` is exact, `_score` and `max_score` are null under a field sort, and each hit carries `sort` when the request sorted.

## Known differences from Elasticsearch

Every place where Postgres needs help to behave like Elasticsearch, what the engine does, and whether readers could see a difference. A workaround may change how an answer is found, never the answer; anything readers could notice is listed as a difference.

| Where Postgres needs help | What the engine does | Effect on answers |
|---|---|---|
| Filters on the stored document are slow on big tables: Postgres keeps `doc` compressed out of line and has no statistics for what is inside it. | Stored columns for the busiest fields, each exactly the translator's expression, with a check against the migrations. | Same answers. |
| A filter on `public.pages`' `meta->>'published'` is misjudged: Postgres underestimates how many pages are published. | `clay.publishedPages` walks pages by primary key and checks `published` in code. | None. |
| Callers add fields to the hits they get after Elasticsearch answers. | Shadow mode compares a copy taken when Elasticsearch answers. | None: readers keep Elasticsearch's answer. |
| Ties in sort order have no fixed order in Elasticsearch. | Postgres breaks ties by id; comparisons treat tied hits as a group. | The order within a tie can differ. |
| A handler stamps `publishTime` with its own clock; a backfill uses the page's. | Comparisons count time fields within their slack as equal (`timeSlack`, ten minutes for `publishTime`). | None for readers. |
| Test environments whose Elasticsearch documents were rewritten when they were copied. | `compareIgnoreFields` sets those fields aside in comparisons. | None; leave it empty in production. |
| Documents Elasticsearch merged from many upserts, such as an index keyed by a name several components share. | A rebuild merges in source order, which can differ from the order the live upserts ran. Copy such documents from Elasticsearch once, or accept the difference. | Can differ for those documents. |
| Ranking by `_score`: Postgres has no BM25. | Matched `should` clauses, weighted by boost, approximate it, and the answer is flagged `approximate`. Keep callers that sort by score on Elasticsearch until they are checked. | The order can differ. |
| `more_like_this` on several fields, text or normalized fields, or a big index's unlisted field; `multi_match` types other than `best_fields`, fuzziness other than `AUTO` with `max_expansions: 1`, or fields without word lists; `nested` queries and any field inside a nested object, `geo_*`, text fields with an analyzer other than `standard`, fields with a `null_value` or `index: false`, `copy_to` targets, `exists` on mapping types whose recording the package doesn't know (`join`, `percolator`, a plugin's types), `match_phrase` on a text field whose `position_increment_gap` isn't the default 100, a `prefix` on a listed field that has held a term over 2,000 bytes, and a `multi_match` term or a `more_like_this` term of a listed field that long (the lists leave such terms out, as no B-tree holds them whole), indices whose mapping turns `_source` off or filters it with `includes` or `excludes` (Elasticsearch answers with that source, and builds updates on it, where the copy keeps the whole document), terms other than true or false on a field under a dynamic object that the mapping doesn't list, fields a `dynamic_templates` entry may map (and `exists` on a dynamic object in a mapping with templates), sorts on fields with `doc_values: false`, dates in a format other than `strict_date_optional_time`, `epoch_millis`, `epoch_second`, `yyyy` or `yyyy-MM-dd`, aggregations, `dis_max`, `match_phrase_prefix`, wildcard patterns other than `*`, named time zones. | Refused with a reason, so Elasticsearch answers; the census counts them. | None. |
| Documents a builder can't build (a missing child component, no URL). | Counted as failed in backfills and repairs. | Same as Elasticsearch: neither store has them. |
| Elasticsearch picks and scores `more_like_this` terms per shard. | The engine uses the whole index's counts from `search.terms`, recounted by each repair run (a term first seen in between counts 1), and marks the translation approximate. | Close scores can order a little differently. |
| Elasticsearch picks a fuzzy spelling per shard. | The engine picks one spelling per field from the whole index's words. | For a word few documents hold, Elasticsearch can also match close words on the shards without it; `multi_match` scores are approximate. |
| A term or word no document holds any more stays in `search.terms` or `search.words`. | It matches nothing. | A typo can be corrected to a word no document holds any more, where Elasticsearch would pick one still in use. |
| Full-text analyzers differ: Elasticsearch's standard analyzer, Postgres's `simple` configuration. | Lowercase words, no stemming, on both sides. | Can differ on URLs and some punctuation. |
| An exact `hits.total` costs Postgres a second query, which is slow over a whole site. | A caller that never reads the total passes `total: false`, and Postgres skips the count. | None for those callers; others get exact totals. |
| A phrase match on a full-text field builds the text-search form of every row it checks. | A text field declared as a column stores its text-search form, with a GIN index. | Same answers. |
| `prefix` on a multi-valued field has no index to serve it on a big table. | `arrayPrefix: false` refuses those queries, so Elasticsearch answers them. | None while Elasticsearch runs; such queries need an index before it goes. |
| Boolean terms, and flag terms without a flags column, compare by containment on `doc`, which a GIN index on `doc` serves. | They match a value, or one inside an array, at each level of the path. | A boolean inside an array inside an array (`[[true]]`), which Elasticsearch flattens, isn't matched (and `must_not` keeps it); `exists` and flags columns still count it. |
| Postgres's double precision finds -0 and 0 equal; Elasticsearch orders -0.0 just below 0. | A term or a range bound at zero on a `double` compares by sign. | A sort ties -0.0 with 0, which Elasticsearch puts -0.0 first, and shows it as 0. |
| Adding doubles, Postgres raises where the sum overflows; Elasticsearch doesn't. | A `sum` or `avg` sort on a `double` field adds its values exactly, as numeric, leaving out a value Elasticsearch reads as infinite. | Two sums a rounding apart can order differently. |
| A B-tree or GIN index entry holds about 2,700 bytes; Elasticsearch indexes a keyword up to 32,766. | The term and word lists leave out a value over 2,000 bytes, and refuse the queries that would need it listed. A declared column's index has no such way out. | A document holding a keyword that long, which doesn't compress below the limit, fails its copy where a declared column (or a site's own index) indexes the field; give such fields an `ignore_above`. |
| Two processes writing one document at the same moment: amphora-search's `put` and `batch` drop Elasticsearch's answer, with the version that would say which write won. | Each process copies one document's writes in the order it called them. | Postgres can keep the other process's version until the next write to the document or a repair. |
| Two write transactions that add the same new listed terms or words in different orders wait on each other, and Postgres aborts one. | The writer runs an aborted transaction again, up to twice. | None. |
| A list that needs every one of its tags (`minimum_should_match` equal to the number of clauses) can't use an index when written as a count. | When every `should` clause is required, the translator joins them with AND. | Same answers. |
| Postgres indexes a hyphenated word whole (`lima-torres`) as well as in parts, which shifts phrase positions. | A phrase with punctuation also tries Postgres's own phrase parser on the same column. | Names looked up as stored find themselves; a query that hyphenates differently from the document can still differ. |
| `must_not` written as `NOT COALESCE(clause, false)` is guessed at 50% per clause, so many excluded tags led to full scans. | `must_not` is written `(clause) IS NOT TRUE`: the same truth table, estimated from the clause's own statistics. | Same answers. |
| A query with no sort ranks text matches by relevance, and Elasticsearch puts shorter fields first. | In query context a text match ranks by Postgres's `ts_rank` normalized by length (shorter first), flagged `approximate`; filter context keeps equal scores. | The same first record in the cases checked; ties between identical names remain. |
| A report sorting by the date expression can't use a stored date column's index. | Parity reports sort by the stored date column where one is declared. | None. |
| A date field holding several dates: one stored date per field keeps date ranges and sorts on their index. | Declare the field in `multiValuedDates`: the writer keeps every date, a range matches when one date is within every bound, and sorts use the smallest or largest. An undeclared field keeps its first date, and the writer logs and counts each document that holds several. | Same answers once declared. |

## Development

```bash
npm install
npm test
```

`npm test` runs the linter and every test, including an integration test against a real Postgres in-process ([PGlite](https://github.com/electric-sql/pglite)): migrations, the copy, the query cases with and without stored columns, query plans on a filled table, and a backfill and repair from Clay-shaped tables.

## License

MIT
