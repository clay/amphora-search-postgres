# amphora-search-postgres

A Postgres read model for [Clay](https://github.com/clay). It copies every write [amphora-search](https://github.com/clay/amphora-search) sends to Elasticsearch into Postgres, answers the same Elasticsearch queries from Postgres, and lets a Clay install move its reads over one index, or one component, at a time, until Elasticsearch can be turned off.

## Status

Pre-release. The first version is being built; nothing is published to npm yet.

## License

MIT
