---
"@anyrange/nest": minor
---

A Nest's store can be in Postgres: `createNest({ storage: postgres(process.env.DATABASE_URL) })`, from `@anyrange/nest/storage/postgres`. A worker and its clients may then be on different machines. It takes a URL or a `pg` pool of your own, keeps its tables under a `prefix` (and a `schema`), and makes them by itself, or leaves that to you with `migrate: false` and `schemaSql()`. `pg` is an optional peer dependency.
