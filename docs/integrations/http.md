# HTTP routes

Nest serves its own routes as a Web handler (`nest.fetch`) and as `effect/http` routes
(`Http.routes(options)`), and gives helpers for an app's own routes.

## Who may call them

Every route needs a token, unless the host turns authentication off by name. The same checks
guard `/mcp` ([mcp.md](mcp.md#over-http)), with the same token.

| Check         | Refused with | What passes                                                                                                                                                 |
| ------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Host`        | `403`        | A loopback name (`localhost`, `127.0.0.1`, `[::1]`), or one of `allowedHosts` (`example.com` for any port, `example.com:8443` for one); `"all"` checks none |
| `Origin`      | `403`        | No `Origin` (a client that is not a browser), or one of `allowedOrigins`, exactly. A web page cannot drive Nest unless the host names its origin            |
| Token         | `401`        | `Authorization: Bearer <token>`, compared in constant time. With no token given, every request is refused with what to set; `token: false` turns it off     |
| A body's type | `415`        | `application/json` for a request with a body: a form or `text/plain` (what a page may send without asking) is refused                                       |
| Raised access | `400`        | A dispatch's `access` and `permissions` at most the agent's own, unless `raiseAccess`                                                                       |

- `Host` and `Origin` come first, so a browser's request goes no further. The `Host` check stops
  a DNS rebinding page from reaching a server on loopback by another name.
- A dispatch may lower an agent's access (`access: "read"`, `{ shell: false }`) and ask for
  approvals (`permissions: "ask"`). It is refused (`InvalidDispatch`, `access_raised`) when it
  asks for more: a higher level, the network or a shell the agent lacks, `permissions: "auto"`
  where the agent asks, or `enforce: "best"` where it is `strict`. `raiseAccess: true` lets the
  token's holder do that: give it only when the token is a trusted operator's.

The options, the same in each form:

```ts
// plain
const nest = await createNest({
  http: {
    token: process.env.NEST_TOKEN, // or false: your own server authenticates every request
    allowedHosts: ["nest.internal"], // the names it is reached by, beside loopback ones
    allowedOrigins: ["https://console.example"], // a web app that calls it, if any
    raiseAccess: false,
  },
});
```

```ts
// Effect
Http.routes({ token: Redacted.make(token), allowedHosts: ["nest.internal"] });
```

A host that mounts `nest.fetch` (or `Http.routes`) in its own server must:

- give a token, or `token: false` only when its own server authenticates each request first;
- name in `allowedHosts` the host names the server is reached by (or `"all"` when a proxy in
  front checks `Host`);
- name a web app's origin in `allowedOrigins` only if that app calls Nest from the browser;
- serve TLS in front of it before it is reached from another machine.

## Nest's routes

| Method and path                           | Body                                                                                                                                                   | Response                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `POST /agents/:agent/dispatch`            | `{ message, thread?, key?, project?, attachments?, data?, title?, idempotencyKey?, supersede? }`                                                       | Waits for the answer: `200 { run, thread, output, text, model, usage? }`                                |
| `POST /agents/:agent/runs`                | The same                                                                                                                                               | At once: `202 { run, thread }`                                                                          |
| `POST /dispatch`, `POST /runs`            | The same, to Nest's own agent (`default`)                                                                                                              | As the two above                                                                                        |
| `GET /catalog`                            | Query: `refresh` (`1` or `true`)                                                                                                                       | The catalog: each harness, its models and efforts, its access table                                     |
| `GET /schedules`                          | Query: `project`, `thread`, `name`                                                                                                                     | The schedules                                                                                           |
| `POST /schedules`                         | `{ message, at? \| every? \| cron?, agent?, project?, ... }`: what `nest.schedules.create` takes ([schedules](../guide/runs-and-threads.md#schedules)) | `201` the schedule                                                                                      |
| `GET /schedules/:id`                      |                                                                                                                                                        | The schedule                                                                                            |
| `PATCH /schedules/:id`                    | What changes of those, but `agent` and `project`; `null` takes a setting away                                                                          | The schedule                                                                                            |
| `GET /schedules/:id/history`              | Query: `limit` (50)                                                                                                                                    | Its executions, the latest first                                                                        |
| `POST /schedules/:id/pause`, `/resume`    |                                                                                                                                                        | The schedule                                                                                            |
| `POST /schedules/:id/trigger`             |                                                                                                                                                        | The execution, which the worker starts                                                                  |
| `DELETE /schedules/:id`                   |                                                                                                                                                        | `204`                                                                                                   |
| `POST /schedules/:id/enable`, `/disable`  |                                                                                                                                                        | The schedule: `resume` and `pause`, by their first names                                                |
| `GET /runs/:id`                           |                                                                                                                                                        | `202 { run, thread, state }` until it ends, then its result or its error                                |
| `POST /runs/:id/steer`                    | `{ message, attachments?, idempotencyKey? }`                                                                                                           | `200 { outcome, steer, run? }`, once it has settled ([outcomes](../guide/runs-and-threads.md#steering)) |
| `GET /steers/:id`, `GET /runs/:id/steers` |                                                                                                                                                        | The steer as stored, or the run's steers                                                                |
| `POST /runs/:id/cancel`                   | `{ reason? }`                                                                                                                                          | `204` once it is cancelled                                                                              |
| `POST /requests/:id`                      | `{ outcome: "allow_once" \| "allow_always" \| "reject", reason? }`                                                                                     | `204`                                                                                                   |
| `GET /events`                             | Query: `after`, `project`, `thread`, `run`, `types` (comma-separated)                                                                                  | The event feed as server-sent events                                                                    |

- The dispatch routes name the thread as a dispatch does: by `thread` (its id), by `key`, or
  neither for a new one ([runs-and-threads.md](../guide/runs-and-threads.md#threads)). An
  `Idempotency-Key` header is the same as `idempotencyKey`, for a steer too. The body may also name the model
  (`model` with `options: { effort }`, or `models`), `instructions`, `access` (a level, or
  `{ level?, network?, shell?, enforce? }`) and `permissions` (`auto` or `ask`); a model Nest
  cannot run is `400` with what it has, and an access above the agent's is `400` unless the
  server allows it (above).
- Bodies are at most 1 MiB.
- A run that waits for runs it started ([orchestration.md](../guide/orchestration.md)) answers `GET
  /runs/:id` with `202` and `state: "waiting_children"` until it has ended; the feed carries its
  `run.waiting` and `run.resumed`, and its children's events with their `parentRun`.
- There are no routes for toolkits: a toolkit's client tools are served over MCP. A schedule
  with no `agent` is Nest's own agent's; `every`, `timeout` and `retry.delay`
  are milliseconds or words (`"1 hour"`). Without `raiseAccess`, a schedule is also held to the agent's
  own `workspace`, or a worktree of Nest's repository, and a `PATCH` is refused where the schedule as it
  would be has more than the agent's own access.
- `GET /events` sends each event as `event: <type>` with `data:` the `FeedEvent` as JSON. A stored
  event has its `gseq` as its `id:`, so a client that reconnects with `Last-Event-ID` goes on
  after it, with no repeat and no gap. Live deltas have no id. A feed that fails sends
  `event: error` and ends.

```sh
curl -N -H "Authorization: Bearer $NEST_TOKEN" \
  'http://127.0.0.1:3000/events?thread=thr_kZ0qg3MI8D4H&types=message.completed,run.succeeded'
```

## The plain API (`nest.fetch`)

`nest.fetch(request)` is a Web `(Request) => Promise<Response>` handler, to mount in Hono, Bun,
Deno or Node's `http` server:

```ts
const nest = await createNest({ agents: [triage], http: { token: process.env.NEST_TOKEN } });
const response = await nest.fetch(request);
```

Without `http.token`, every request is refused (`401`) with what to set.

## An app's own routes (`@anyrange/nest/effect`)

In `@anyrange/nest/effect`, and in a project's `app.ts` that `nest serve` serves, routes are `effect/http`
routes whose handlers `yield*` Nest:

```ts
// app.ts
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Nest from "@anyrange/nest/effect";
import triage from "./agents/triage/agent.ts";

const Report = Schema.Struct({ report: Schema.String });

// The path names the thread by a key of the caller's.
const dispatchReport = Effect.gen(function* () {
  const { key = "" } = yield* HttpRouter.params;
  const { report } = yield* HttpServerRequest.schemaBodyJson(Report);
  return yield* Nest.dispatch(triage, { key, message: report });
});

export default Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/triage/:key",
    Nest.Http.respond(Effect.flatMap(dispatchReport, Nest.Http.awaitRun)),
  ),
  HttpRouter.add(
    "POST",
    "/triage/:key/async",
    Nest.Http.respond(Effect.map(dispatchReport, Nest.Http.accepted)),
  ),
);
```

### `Http` helpers

| Helper                     | What it does                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `Http.routes(options)`     | Nest's routes, above, behind `Http.guard(options)`                                 |
| `Http.guard(options, ...)` | The checks above as route middleware; `"boundary"` checks `Host` and `Origin` only |
| `Http.respond(effect)`     | Answers an error with `{ error, tag }` and its status; logs a 5xx with its causes  |
| `Http.awaitRun(run)`       | Waits for the run: `{ run, thread, output, text, model }`                          |
| `Http.accepted(run)`       | `202 { run, thread }` at once                                                      |
| `Http.runState(run)`       | `202 { run, thread, state }` until it ends, then its result or its error           |
| `Http.serve(routes, opts)` | Node's HTTP server as a layer (`{ port, host }`), needing `Nest`                   |

### Signing harnesses in

Nest's routes cannot sign a harness in or out: whoever can chooses the account every run is on. An app gives [`nest.auth`](../guide/harnesses.md#signing-in-and-out) routes of its own, behind its own check of who is asking:

```ts
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const harness = Effect.map(HttpRouter.params, ({ harness = "" }) => harness);
const nest = Nest.Nest;

const signInRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/harnesses/:harness/auth",
    Nest.Http.respond(
      Effect.gen(function* () {
        const state = yield* (yield* nest).auth.state(yield* harness);
        return HttpServerResponse.jsonUnsafe(state);
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/harnesses/:harness/auth/respond",
    Nest.Http.respond(
      Effect.gen(function* () {
        const answer = yield* HttpServerRequest.schemaBodyJson(Nest.Auth.Answer);
        return HttpServerResponse.jsonUnsafe(
          yield* (yield* nest).auth.respond(yield* harness, answer),
        );
      }),
    ),
  ),
  // `signIn` (its body is `Nest.Auth.SignInOptions`), `cancel` and `signOut` the same way.
);
```

### Statuses (`Http.respond`)

| Error                                                                       | Status                                                        |
| --------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `InvalidDispatch`, a body or query that does not decode                     | `400`                                                         |
| `UnknownAgent`, `UnknownRun`, `UnknownRequest`, `ThreadError` (`not_found`) | `404`                                                         |
| `ThreadError` (`busy`, `deleted`), `ThreadKeyTaken`, `RunCancelled`         | `409`                                                         |
| A body over 1 MiB                                                           | `413`                                                         |
| `AuthError`                                                                 | `400`; `409` (`in_progress`, `not_waiting`); `502` (`failed`) |
| `NoResult`, `HarnessError`                                                  | `502`                                                         |
| `ModelsExhausted`, `RunInterrupted`, `HarnessError` (`cancelled`)           | `503`                                                         |
| `HarnessError` (`timeout`, `idle`)                                          | `504`                                                         |
| Anything else                                                               | `500`                                                         |

A client reads the message of Nest's own errors, built from their fields; any other error is
answered as `Internal error`, so an agent's stderr or a path never reaches it.

## Serving with the CLI

`nest serve` serves `Http.routes`, `/mcp` and your `app.ts` if there is one. It takes the token
from `--token`, else `NEST_TOKEN` (`NEST_MCP_TOKEN`, its old name, is still read, with a
warning), else generates one and prints it with how to call it:

```text
$ nest serve --port 4317
[nest] serving /srv/triage on http://127.0.0.1:4317, MCP at /mcp
[nest] token (generated; set NEST_TOKEN or --token to keep one): 3q2-7w...
[nest] call it with: curl -H "Authorization: Bearer $NEST_TOKEN" -H "content-type: application/json" -d '{"message":"hello"}' http://127.0.0.1:4317/dispatch
```

`--no-auth` serves with no token, on a loopback host only: it refuses any other. The host it is
bound to is an allowed `Host`; `--allowed-host`, `--allowed-origin` and `--raise-access` are the
options above. `app.ts`'s routes get the `Host` and `Origin` checks but not the token: they
authenticate themselves, as a webhook checks its signature.

See [cli.md](cli.md#nest-serve) and [mcp.md](mcp.md#over-http).
