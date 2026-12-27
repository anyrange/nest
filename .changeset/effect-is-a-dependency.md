---
"@anyrange/nest": minor
---

Nest brings its own Effect. `effect` and `@effect/platform-node` are dependencies now and no longer peers, so `@anyrange/nest` installs in an app that has another Effect, Effect 3 included. A program on `@anyrange/nest/effect` keeps its `effect` in the range Nest has (`~4.2.2`), so that both share one.

A provider or an `observability` made by one copy of the package works in a Nest of another, as when a bundler puts Nest in two layers of a server.
