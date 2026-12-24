---
"@anyrange/nest": minor
---

An app can use a Nest on another machine. `connectNest({ url, token })` from `@anyrange/nest/remote` gives the calls of a `Nest` over its HTTP routes: feeds go on after a dropped connection with no event lost or repeated, and `run.wait()` outlives it. `nest.tokens` (and `nest token add|ls|rm`) makes a token for each client, revoked one at a time, and `nest.environment()` says which Nest a store is. The HTTP routes gain what the client needs, among them `GET /environment`, `/runs/:id/record`, `/threads/:id/events` and `/events/stored`, and an error's `reason`.
