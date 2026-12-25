# Telemetry viewer

A page to read the telemetry a Nest [keeps](../../docs/guide/observability.md#keep-them-in-nest): what models
and tools did and cost, traces, issues, logs, metrics, a live tail and a map of what calls what.

It is a service of its own that you host beside a Nest. It is no part of `@anyrange/nest`, which knows
nothing of it, and it uses only what the Nest gives any client: the `/telemetry` routes.

```sh
nest serve --observability                                  # the Nest, wherever it runs
nest token add viewer --access read                         # a token to sign in with

pnpm --filter @nest/viewer build
node playground/viewer/server.ts --nest http://127.0.0.1:3000     # http://127.0.0.1:3080
```

Or in a container, of the page as it was built:

```sh
docker build -t nest-viewer playground/viewer
docker run -p 127.0.0.1:3080:3080 -e NEST_URL=http://nest.internal:3000 nest-viewer
```

| Flag     | Variable   | Default                 | What it is                                  |
| -------- | ---------- | ----------------------- | ------------------------------------------- |
| `--nest` | `NEST_URL` | `http://127.0.0.1:3000` | Where the Nest is, with its path            |
| `--port` | `PORT`     | `3080`                  | Where the viewer is                         |
| `--host` | `HOST`     | `127.0.0.1`             | What it listens on (`0.0.0.0` in the image) |

The server serves the page and passes `/telemetry` on, and nothing else of the Nest. It keeps nothing and
holds no token. The reader signs in with one, which the page keeps for that tab; `read` is enough for all but
changing an issue, which takes `use`. An address that ends with `#token=...` signs in, and the token is
taken out of it at once.

A Nest that is reached by a name takes it with `--allowed-host`. To reach the viewer from another machine,
put it behind something that speaks HTTPS: the token goes through it.

## Work on it

```sh
pnpm --filter @nest/viewer dev:nest                              # made-up telemetry, on port 3000
pnpm --filter @nest/viewer dev                                   # the page, asking it
NEST_URL=http://127.0.0.1:4000 pnpm --filter @nest/viewer dev    # or another Nest
```

Open what `dev` prints with `#token=read` after it. `dev:nest` has the tokens `read`, `use` and `ingest`;
`--empty` starts it with nothing written, `--quiet` writes nothing more. The page runs under a policy that
allows no other host and no inline script, which `server.ts` sets and `dev` does not: look at a change there
too.

What is seen is in the address (`src/place.ts`), so a link opens the same and Back works. A question
is asked again on Reload, on another filter, and quietly when `live` says that something was
written, never on a timer.
