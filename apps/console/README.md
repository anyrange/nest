# Nest console

A page that reads a Nest's telemetry: what models and tools did and cost, traces, issues, logs,
metrics, a live tail and a map of what calls what. `nest serve --observability --ui` serves it at
`/console/`. Its address with a token in it (`/console/#token=...`) signs in; the token is taken out
of the address at once and kept for that tab. A `read` token is enough for all but changing an issue.

## Work on it

```sh
pnpm --filter @nest/console dev:nest                              # made-up telemetry, on port 3000
pnpm --filter @nest/console dev                                   # the page, asking it
NEST_URL=http://127.0.0.1:4000 pnpm --filter @nest/console dev    # or another Nest
```

Open what `dev` prints with `#token=read` after it. `dev:nest` has the tokens `read`, `use` and
`ingest`. It serves the built page too, at `/console/`, under the policy it has to run under: look at
a change there after `pnpm --filter @nest/console build`. `--empty` after `dev:nest`
starts with nothing written, `--quiet` writes nothing more.

What is seen is in the address (`src/place.ts`), so a link opens the same and Back works. A question
is asked again on Reload, on another filter, and quietly when `live` says that something was
written, never on a timer.
