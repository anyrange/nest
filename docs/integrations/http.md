# HTTP routes

Nest serves its own routes as a Web handler (`nest.fetch`) and as `effect/http` routes
(`Http.routes(options)`), and gives helpers for an app's own routes.

## Who may call them

Every route needs a token, unless the host turns authentication off by name; `GET /environment`
and a machine's (`GET /machines/:id/nest/environment`) alone answer without one, with no more than
which Nest it is. The same checks guard `/mcp` ([mcp.md](mcp.md#over-http)), with the same token.

| Check         | Refused with | What passes                                                                                                                                                                          |
| ------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Host`        | `403`        | A loopback name (`localhost`, `127.0.0.1`, `[::1]`), or one of `allowedHosts` (`example.com` for any port, `example.com:8443` for one); `"all"` checks none                          |
| `Origin`      | `403`        | No `Origin` (a client that is not a browser), or one of `allowedOrigins`, exactly. A web page cannot drive Nest unless the host names its origin                                     |
| Token         | `401`        | `Authorization: Bearer <token>`: the host's own (`http.token`), compared in constant time, or one of [`nest.tokens`](remote.md#a-token-for-each-client). `token: false` turns it off |
| A body's type | `415`        | `application/json` for a request with a body: a form or `text/plain` (what a page may send without asking) is refused. `POST /attachments` takes any type                            |
| Raised access | `400`        | A dispatch's `access`, `permissions` and reach at most its preset's own (`read` and Nest's own directory, without one), and a steer only to a run within them, unless `raiseAccess`  |

- A request with a `Nest-Environment` header, the `id` of the Nest it is for, is refused (`421`) by any
  other. `connectNest` sends it.
- `Host` and `Origin` come first, so a browser's request goes no further. The `Host` check stops
  a DNS rebinding page from reaching a server on loopback by another name.
- A client's token may be made to do [less than all](remote.md#what-a-token-lets-its-holder-do):
  one that only reads is refused (`403`) everything but a `GET`, and one that is not `full` all that
  `manage` opens. What a client's token asks for is written down as its (`actor`), unless the body
  names another.
- A dispatch may lower its preset's access (`access: "none"`, `{ shell: false }`) and ask for
  approvals (`permissions: "ask"`). It is refused (`InvalidDispatch`, `access_raised`) when it
  asks for more: a higher level, the network or a shell the preset lacks, `permissions: "auto"`
  where the preset asks, or `enforce: "best"` where it is `strict`. Nor may it send the run
  elsewhere: a `workspace` other than the preset's own or a worktree of Nest's repository, a `cwd`
  outside the workspace, `mcpServers` or `skills` (they run programs, reach servers or read files the agent was not given),
  or `toolkits` switched on. A message on a thread whose last run had more than that is refused
  (`access_raised`), since it would go on as that one did. `raiseAccess: true` lets the token's holder do all of that: give it
  only when the token is a trusted operator's.
- A `cwd` is checked by its words (no `..`, not absolute) and, without `raiseAccess`, again by the
  worker once it has the workspace: with symbolic links resolved, it must stay inside it, or the
  run fails. A link an agent left in a worktree cannot lead a later run out of it.
- A steer (`POST /runs/:id/steer`) is held to the same rule as the dispatch it would reach: one to
  a run dispatched with more than its preset's own (from the process itself, or a server that let
  it raise access) is refused (`400`, `access_raised`), running or ended, since its words would
  reach that run's session or a follow-up that keeps all its settings.

### Browsers (CORS)

A web app on an origin in `allowedOrigins` calls the routes from the browser:

- Its requests are answered with `Access-Control-Allow-Origin` (the origin itself) and
  `Vary: Origin`.
- Its preflight (`OPTIONS`) is answered `204` once `Host` and `Origin` pass, before the token is
  looked at, since a browser sends none with it: `Access-Control-Allow-Methods` `GET, POST, PUT,
  PATCH, DELETE, OPTIONS`, `Access-Control-Allow-Headers` `Authorization, Content-Type,
  Last-Event-ID, X-Attachment-Name, Idempotency-Key, Nest-Environment`, and `Access-Control-Max-Age` a day.
- Any other origin is `403`, preflight or not. The token is still needed for every other request.

The options, the same in each form:

```ts
// plain
const nest = await createNest({
  http: {
    token: process.env.NEST_TOKEN, // or false: your own server authenticates every request
    allowedHosts: ["nest.internal"], // the names it is reached by, beside loopback ones
    allowedOrigins: ["https://console.example"], // a web app that calls it, if any
    raiseAccess: false,
    sseHeartbeatMillis: 15_000, // `GET /events`'s keepalive; 0 sends none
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

`connectNest` ([remote.md](remote.md)) is a client of all of them, for an app of yours.

### Runs

| Method and path                                  | Body                                                                                                                                                               | Response                                                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /dispatch`                                 | What `nest.dispatch` takes, as JSON ([below](#what-a-dispatch-takes))                                                                                              | Waits for the answer: `200 { run, thread, output, text, model, usage? }`                                                                                                   |
| `POST /runs`                                     | The same                                                                                                                                                           | At once: `202 { run, thread, project, preset?, job? }`                                                                                                                     |
| `GET /runs`                                      | Query: `project`, `preset`, `job`, `thread`, `parentRun`, `rootRun`, `idempotencyKey`, `states` (comma-separated), `since` (ISO), `limit`                          | The runs, newest first                                                                                                                                                     |
| `GET /runs/:id`                                  |                                                                                                                                                                    | `202 { run, thread, state }` until it ends, then its result or its error                                                                                                   |
| `GET /runs/:id/record`                           |                                                                                                                                                                    | The run as the store has it, whatever its state                                                                                                                            |
| `GET /runs/:id/events`                           | Query: `after` (a `seq` of the run's), `limit`                                                                                                                     | Its stored events                                                                                                                                                          |
| `GET /runs/:id/diff`                             | Query: `fromRef`, `toRef`, `ignoreWhitespace`, `maxPatchBytes`, `includeUntracked`, `excludePaths` (again for each)                                                | What it changed in its files ([workspaces.md](../guide/workspaces.md#what-changed))                                                                                        |
| `POST /runs/:id/steer`                           | `{ message, attachments?, idempotencyKey?, queue?, actor? }`                                                                                                       | `200 { outcome, steer, run?, reason? }`, once it has settled ([outcomes](../guide/runs-and-threads.md#steering)); `400` for a run with raised access, unless `raiseAccess` |
| `GET /steers`, `/steers/:id`, `/runs/:id/steers` | Query of the first: `project`, `thread`, `run`, `statuses` (comma-separated)                                                                                       | The steers as stored, or the one                                                                                                                                           |
| `POST /runs/:id/interrupt`                       | `{ reason?, actor? }`, or none                                                                                                                                     | `{ interrupted }`: whether there was a turn to end ([interrupting](../guide/runs-and-threads.md#interrupting-a-turn))                                                      |
| `POST /runs/:id/cancel`                          | `{ reason?, actor? }`, or none                                                                                                                                     | `204` once it is cancelled                                                                                                                                                 |
| `GET /requests`                                  | Query: `project`, `thread`, `run`                                                                                                                                  | The open requests                                                                                                                                                          |
| `POST /requests/:id`                             | A `Decision` (`{ outcome: "allow_once" \| "allow_always" \| "reject", reason? }`) or a `QuestionAnswer` (`{ answers, cancelled? }`), each with `actor?`            | `204`; `400` (`InvalidAnswer`) for one its request does not take                                                                                                           |
| `GET /events`                                    | Query: `after` (a `gseq`, or `now`), `project`, `thread`, `run`, `types` (comma-separated), `live` (`false` for the stored events alone), `coalesceMs` (0 to 1000) | The event feed as server-sent events ([below](#the-event-feed))                                                                                                            |
| `GET /events/head`                               |                                                                                                                                                                    | `{ gseq }`: the store's last event's, 0 for none                                                                                                                           |
| `GET /events/stored`                             | Query: `after`, `project`, `thread`, `run`, `types`, `limit` (100, at most 1000)                                                                                   | A page of the stored events, as JSON                                                                                                                                       |
| `GET /environment`                               |                                                                                                                                                                    | Which Nest it is: `{ id, protocol }`, and with a token `project`, `presets`, `role` and `head` too                                                                         |

### Threads

| Method and path              | Body                                                  | Response                                                                                                     |
| ---------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET /threads`               | Query: `project`, `archived` (`1` or `true`), `limit` | The threads, most recently changed first                                                                     |
| `GET /threads/:id`           |                                                       | `{ thread, runs, transcript }`                                                                               |
| `PATCH /threads/:id`         | `{ title?, archived?, actor? }`                       | The thread, renamed, archived or unarchived                                                                  |
| `DELETE /threads/:id`        | Query: `force`. Body: `{ actor? }`, or none           | `204`; `409` while it runs, or for uncommitted changes, unless `force`                                       |
| `GET /threads/:id/timeline`  | Query: `limit`, `beforeRun`, `includeSubagentItems`   | The thread as a chat shows it ([timeline](../guide/runs-and-threads.md#the-timeline))                        |
| `POST /threads/:id/fork`     | `{ fromRun?, title?, actor? }`, or none               | `201` the new thread ([forking](../guide/runs-and-threads.md#forking-a-thread))                              |
| `POST /threads/:id/compact`  | `{ instructions? }`, or none                          | `{ beforeTokens?, afterTokens?, summary? }`; `501` where its provider cannot                                 |
| `POST /threads/:id/rollback` | `{ toRun?, checkpoint?, force?, actor? }`, or none    | `{ thread, runs, run?, checkpoint? }`; `409` while it runs, or for files in the way ([below](#rolling-back)) |
| `GET /threads/:id/diff`      | Query: as `GET /runs/:id/diff`                        | What the thread changed since it began                                                                       |
| `GET /threads/:id/events`    |                                                       | Every stored event of the thread and its runs, oldest first                                                  |

#### Rolling back

Where the thread's runs kept checkpoints, a rollback puts the workspace's files back as they were
at one, by [the rules of `nest.threads.rollback`](../guide/runs-and-threads.md#rolling-a-thread-back).
**Without `force`, it discards** what was edited and made since, so diff first
(`GET /threads/:id/diff`). It is `409` while the thread has a run that has not ended (`ThreadError`,
`busy`) and for files in the way that no checkpoint holds (`CheckpointError`, `unsafe_restore`),
whose message names no path.

### Workspaces, attachments, models

| Method and path             | Body                                                                                                    | Response                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /workspaces`           | Query: `project`, `thread`                                                                              | The worktrees Nest made and has not removed                                        |
| `DELETE /workspaces/:id`    | Query: `force`                                                                                          | `204`; `409` while in use or with uncommitted changes, unless `force`              |
| `POST /workspaces/clean`    | Body: `idle` (ms, or `"7 days"`), `archived`, `merged`; none for the server's own rules                 | `{ cleaned, kept }` ([workspaces.md](../guide/workspaces.md#cleaning))             |
| `GET /workspaces/:id/diff`  | Query: as `GET /runs/:id/diff`                                                                          | What is not committed in it, by default                                            |
| `POST /attachments`         | JSON `{ data \| bytes, encoding?, mediaType?, name? }`, or the bytes themselves ([below](#attachments)) | `201` its meta: `{ id, name?, mediaType, size, sha256, createdAt }`                |
| `GET /attachments`          |                                                                                                         | Every one's meta, oldest first                                                     |
| `GET /attachments/:id`      |                                                                                                         | Its bytes, with its type                                                           |
| `GET /attachments/:id/meta` |                                                                                                         | Its meta                                                                           |
| `DELETE /attachments/:id`   |                                                                                                         | `204`; `404` for none                                                              |
| `GET /catalog`              | Query: `refresh` (`1` or `true`)                                                                        | The catalog: each provider, its models and their settings, its access table        |
| `GET /harnesses`            |                                                                                                         | The names of Nest's providers, in order                                            |
| `GET /plan-usage/:provider` |                                                                                                         | Its plan's usage ([plan usage](../guide/providers.md#plan-usage))                  |
| `GET /default-model`        |                                                                                                         | The saved default, a [selection](../guide/models.md), or `404` for none            |
| `PUT /default-model`        | `{ provider, model, options? }`                                                                         | What was saved, by the catalog's id                                                |
| `DELETE /default-model`     |                                                                                                         | `204`                                                                              |
| `GET /models`               |                                                                                                         | The saved lists of models, by name ([saved lists](../guide/models.md#saved-lists)) |
| `GET /models/:name`         |                                                                                                         | One list; `404` (`NoModels`) when none is saved                                    |
| `PUT /models/:name`         | `{ models }`: selections, in order                                                                      | What was saved, by the catalog's ids                                               |
| `DELETE /models/:name`      |                                                                                                         | `204`                                                                              |
| `GET /favorite-models`      |                                                                                                         | The models a person marked                                                         |
| `PUT /favorite-models`      | `{ models }`                                                                                            | What was saved                                                                     |
| `GET /cooldowns`            |                                                                                                         | What is passed over after a usage limit                                            |
| `DELETE /cooldowns`         | Query: `provider`, `model`                                                                              | Ends a model's, a provider's (without `model`) or every cooldown: `{ cleared }`    |
| `GET /limits?refresh`       |                                                                                                         | Every provider's plan usage: `[{ provider, label, usage }]`                        |
| `GET /usage`                | `?by&since&until&project&preset&thread&rootRun&timeZone`                                                | What the runs used ([usage](../guide/models.md#usage-tracking))                    |
| `GET /prices`               |                                                                                                         | The prices set: `[{ provider, model, input, output, ... }]`                        |
| `PUT /prices`               | `{ model: { provider, model }, price }`                                                                 | `204`                                                                              |
| `DELETE /prices`            | Query: `provider`, `model`                                                                              | `204`                                                                              |
| `GET /changes`              |                                                                                                         | Server-sent events (`change`, `{ kind }`): what of the above changed               |

### Other machines

The Nests this one [reaches for its clients](remote.md#one-nest-for-many-machines). A client's token
sees those it was made for alone; another is `404`.

| Method and path             | Body                                                                                | Response                                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /machines`             |                                                                                     | The machines: `{ id, name, kind, addedAt }`, and with `manage` and `full` their `settings`                                                       |
| `GET /machines/:id`         |                                                                                     | One, by its id or name                                                                                                                           |
| `GET /machines/:id/status`  |                                                                                     | `{ state, detail? }`: `ready`, or why it cannot be asked                                                                                         |
| `* /machines/:id/nest/*`    | What the route there takes                                                          | The routes of the Nest there. `502` (`MachineError`, `unreachable`) when it does not answer, `424` when it does not take this Nest or is another |
| `* /machines/:id/app/*`     | What the route there takes                                                          | The app's own routes there, from its server's origin                                                                                             |
| `GET /machine-kinds`        |                                                                                     | With `manage`: the ways to reach one, with the settings each takes                                                                               |
| `POST /machines`            | `{ name, kind?, settings, token? }`; the token is `{ secretValue }` or `{ secret }` | With `manage`: `201` the machine, once its Nest has answered                                                                                     |
| `DELETE /machines/:id`      |                                                                                     | With `manage`: `204`                                                                                                                             |
| `POST /machines/:id/update` | `{ force? }`                                                                        | With `manage`: `204` once its server is of this version; `501` for a kind that only reaches it                                                   |

### Providers and sign-ins

There only with `manage: true` (`http: { manage: true }`, `Http.routes({ manage: true })`, `nest serve --manage`), `404` without. Whoever may use them chooses the programs Nest starts, and so may run any on this machine, and chooses the account every run is on: turn it on where everyone with the token may do that. With it, `GET /catalog` also has each provider's `account`, for the host's own token and a client's of `full` access.

| Method and path                  | Body                                                                                                       | Response                                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /provider-kinds`            |                                                                                                            | What may be added, with the settings each takes                                                         |
| `GET /providers`                 |                                                                                                            | [Every provider](../guide/providers.md#providers-a-person-sets-up), in order                            |
| `POST /providers`                | `{ id, kind, ...settings }`; a secret is `env: { NAME: { secretValue } }`, or `{ secret }` for a reference | `201` the provider                                                                                      |
| `PATCH /providers/:id`           | The settings to change, with `enabled`; `null` takes one away                                              | The provider                                                                                            |
| `DELETE /providers/:id`          |                                                                                                            | `204`                                                                                                   |
| `POST /providers/:id/check`      | `{}`                                                                                                       | `{ entry }`: its catalog entry, asked now, or `null`                                                    |
| `POST /providers/:id/install`    | `{}`                                                                                                       | The provider, once its program is [installed or updated](../guide/providers.md#installing-and-updating) |
| `GET /provider-registry`         |                                                                                                            | The agents there are to add                                                                             |
| `POST /provider-registry/:agent` | `{}`                                                                                                       | `201` the provider                                                                                      |
| `PUT /provider-order`            | `{ providers }`                                                                                            | `204`                                                                                                   |
| `GET /providers-page`            |                                                                                                            | [What a settings page shows](../guide/providers.md#a-settings-page), whole                              |
| `POST /providers-page`           | A change it makes: `{ type: "update", id, changes }`, ...                                                  | The page, as it then is                                                                                 |
| `GET /auth/:provider`            |                                                                                                            | Its [sign-in's state](../guide/providers.md#signing-in-and-out)                                         |
| `GET /auth/:provider/watch`      |                                                                                                            | Server-sent events (`state`): the state now, then each new one                                          |
| `POST /auth/:provider/sign-in`   | `{ method?, browser? }`                                                                                    | The state                                                                                               |
| `POST /auth/:provider/respond`   | `{ flow, interaction, response }`                                                                          | The state                                                                                               |
| `POST /auth/:provider/cancel`    | `{ flow? }`                                                                                                | The state                                                                                               |
| `POST /auth/:provider/sign-out`  | `{}`                                                                                                       | The state                                                                                               |

A body that is not what its route takes is refused in words that quote none of it. An app that lets some of its users do this gives `nest.providers` and `nest.auth` routes of its own, behind its own check of who is asking.

### Schedules

| Method and path                        | Body                                                                                                                                                    | Response                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `POST /signals`                        | `{ name, payload?, project?, id? }` ([signals](../guide/follows.md#signals))                                                                            | `201` the signal                       |
| `GET /follows`                         | Query: `project`, `thread`, `states` (apart by commas)                                                                                                  | The follows                            |
| `POST /follows`                        | `{ thread, runs?, threads?, signals?, mode?, message?, timeout? }`: what `nest.follows.create` takes ([follows](../guide/follows.md))                   | `201` the follow                       |
| `GET /follows/:id`                     |                                                                                                                                                         | The follow                             |
| `DELETE /follows/:id`                  | `{ reason? }`, or none                                                                                                                                  | The follow, cancelled                  |
| `GET /schedules`                       | Query: `project`, `thread`, `name`, `enabled`                                                                                                           | The schedules                          |
| `POST /schedules`                      | `{ message, at? \| every? \| cron?, preset?, project?, ... }`: what `nest.schedules.create` takes ([schedules](../guide/runs-and-threads.md#schedules)) | `201` the schedule                     |
| `GET /schedules/:id`                   |                                                                                                                                                         | The schedule                           |
| `PATCH /schedules/:id`                 | What changes of those, but `preset` and `project`; `null` takes a setting away                                                                          | The schedule                           |
| `GET /schedules/:id/history`           | Query: `limit` (50)                                                                                                                                     | Its executions, the latest first       |
| `POST /schedules/:id/pause`, `/resume` |                                                                                                                                                         | The schedule                           |
| `POST /schedules/:id/trigger`          | `{ actor? }`, or none                                                                                                                                   | The execution, which the worker starts |
| `DELETE /schedules/:id`                |                                                                                                                                                         | `204`                                  |

A flag in a query is `true` or `1`, `false` or `0`; a count is a whole number, 1 or more.

### Telemetry

A Nest that [keeps its telemetry](../guide/observability.md#keep-them-in-nest) has these as well. The
first takes any token but one that only reads; to read, `read` is enough.

| Route                                                      | Takes                                                                                                                | Answers                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `POST /otlp/v1/traces`, `/logs`, `/metrics`                | OTLP, as JSON or protobuf, plain or gzip, up to 20 MiB                                                               | As OTLP says; `429` with `Retry-After` while too much waits             |
| `GET /telemetry/spans`                                     | A filter (below), with `limit` (50, at most 500) and `cursor`                                                        | `{ items, next? }`, the newest first                                    |
| `GET /telemetry/logs`                                      | A filter; `severity` is the least                                                                                    | `{ items, next? }`                                                      |
| `GET /telemetry/metrics`                                   | A filter; without `name`, each series with its last point                                                            | `{ items, next? }`                                                      |
| `GET /telemetry/traces/:id`                                |                                                                                                                      | The trace: its spans whole and its logs                                 |
| `GET /telemetry/issues`                                    | A filter (time, `service`, `project`, `thread`, `run`, `q`), and `state`: `open`, `regressed`, `resolved`, `ignored` | `{ items, next? }`                                                      |
| `GET /telemetry/issues/:id`                                |                                                                                                                      | The issue, with its stack, its trend and spans it was in                |
| `POST /telemetry/issues/:id/resolve`, `/reopen`, `/ignore` |                                                                                                                      | The issue                                                               |
| `GET /telemetry/facets`                                    | A filter, and `keys` (comma-separated): columns, `severity`, attributes                                              | `[{ key, values: [{ value, count }] }]`                                 |
| `GET /telemetry/latency`                                   | A filter                                                                                                             | Counts, errors and percentiles over time, and the cells of a heatmap    |
| `GET /telemetry/outliers`                                  | A filter: the selection; `baseFrom`, `baseTo`: what it is compared with                                              | What the selection has more often than the rest, ranked                 |
| `GET /telemetry/map`                                       | A filter                                                                                                             | Which service calls which, and which models and tools                   |
| `GET /telemetry/ai`                                        | A filter                                                                                                             | Calls, errors, tokens, cost and percentiles by model, and calls by tool |
| `GET /telemetry/scores`, `POST /telemetry/scores`          | A filter; or `{ traceId \| run, spanId?, name, value, comment?, source? }`                                           | `{ items, next? }`; or `201` the score                                  |
| `GET /telemetry/stream`                                    | A filter, and `types`: `span`, `log`, `issue`                                                                        | What is written from now on, as server-sent events                      |
| `GET /telemetry/status`                                    |                                                                                                                      | How much there is, waits and was let go of                              |

A filter is of `from` and `to` (an ISO date, or how long ago: `15m`, `1h`, `7d`), `service`, `name`,
`status`, `severity`, `q` (words), `traceId`, `run`, `thread`, `project`, `operation`, `provider`,
`model`, `tool`, `issue`, `minMs`, `maxMs`, and `attr` (`key=value`, once for each). What is computed is
of the last 24 hours unless it says. Times in answers are nanoseconds since the epoch, as text, and
durations numbers of nanoseconds.

### What a dispatch takes

The dispatch routes' body is what `nest.dispatch` takes, as JSON, but `tools`, `check` and `signal`. A
field it does not know is refused (`400`), so that no request runs on something else than it says:

```sh
curl -H "Authorization: Bearer $NEST_TOKEN" -H "content-type: application/json" \
  http://127.0.0.1:3000/dispatch -d '{
    "message": "Which of our rivers is longest?",
    "model": { "provider": "claude", "model": "claude-opus-5-6", "options": { "effort": "high" } },
    "result": { "type": "object", "properties": { "river": { "type": "string" } }, "required": ["river"] }
  }'
```

`message`, `preset` (a preset's or a [job](../guide/jobs.md)'s name), `model` (a
[selection](../guide/models.md), a list of them, or `{ list }`), `result` (a JSON Schema, of an object),
`resultRetries`, `thread` or `key`, `project`, `title`, `attachments`, `data`, `runData`,
`instructions`, `instructionsMode`, `context`, `freshContext`, `mode`, `access`, `permissions`,
`ceiling`, `workspace`, `cwd`, `ref`, `toolkits`, `mcpServers`, `skills` (by name or path),
`checkpoints`, `reportProblems`, `onInterrupted`, `idempotencyKey`, `idempotency`, `supersede`, `actor`,
`notify` (`{ thread, message? }`: [a thread to tell](../guide/follows.md#a-dispatch-that-tells-a-thread)),
`budget` (`{ cost?, tokens? }`), `concurrency` (a [group](../guide/runs-and-threads.md#a-limit-for-some-of-them) of the server's), `turnTimeout`, `idleTimeout`, `maxPause`, `timeout` and `wrapUp`
(`{ after, message }`: [how long the run may take](../guide/runs-and-threads.md#how-long-a-run-may-take)); each time is milliseconds, or a number and its unit (`"90
seconds"`, `"1.5 minutes"`). A duration that is negative, endless or in other words (`"-5
seconds"`, `".5 seconds"`, `"1e3 seconds"`, `"Infinity"`) is `400`. What a request
may not raise without `raiseAccess` is [above](#who-may-call-them).

- The dispatch routes name the thread as a dispatch does: by `thread` (its id), by `key`, or
  neither for a new one ([runs-and-threads.md](../guide/runs-and-threads.md#threads)). An
  `Idempotency-Key` header is the same as `idempotencyKey`, for a steer too. A model Nest cannot
  run is `400` with what it has, and an access above the preset's is `400` unless the server allows
  it (above).
- Bodies are at most 1 MiB, but `POST /attachments`'s, which is held to the attachment store's
  limit (25 MiB by default).
- A run that waits for runs it started ([delegation.md](../guide/delegation.md)) answers `GET
  /runs/:id` with `202` and `state: "waiting_children"` until it has ended (`"waiting"` for a
  [job](../guide/jobs.md) that waits for an answer or a time); the feed carries its
  `run.waiting` and `run.resumed`, and its children's events with their `parentRun`.
- There are no routes for toolkits: a toolkit's client tools are served over MCP. A schedule with no
  `preset` goes on as its thread's last run did, or runs as a dispatch without one; `every`, `timeout` and
  `retry.delay` are milliseconds or words (`"1 hour"`). Without `raiseAccess`, a schedule is also held to
  the preset's own `workspace`, or a worktree of Nest's repository, and a `PATCH` is refused where the
  schedule as it would be has more than the preset's own access.

### The event feed

- `GET /events` sends each event as `event: <type>` with `data:` the `FeedEvent` as JSON. A stored
  event has its `gseq` as its `id:`, so a client that reconnects with `Last-Event-ID` goes on
  after it, with no repeat and no gap. Live deltas have no id. A feed that fails sends
  `event: error` and ends.
- Without `after`, it starts from the store's first event. `after=now` starts at the store's head,
  so a page that only wants what comes next does not read the history first; `GET /events/head`
  gives that `gseq` (`{ gseq }`), to read the state as of it and then follow from it.
- Once it has sent every event that matches of those stored when it was asked for, it sends a
  comment, `: sync <gseq>` (that head): what follows is new. With `after=now`, it is the first
  thing sent. A live delta of a run in progress that came while it caught up is not sent.
- A quiet feed sends a comment (`: keepalive`) every `sseHeartbeatMillis` (15 seconds by default),
  so a proxy does not close it.
- `coalesceMs` joins the deltas of one item of a run (a message, reasoning, a tool's output) that
  come within so many milliseconds of each other into one event: fewer events for a page that
  renders each. `0`, the default, sends each as it comes.

```sh
curl -N -H "Authorization: Bearer $NEST_TOKEN" \
  'http://127.0.0.1:3000/events?thread=thr_kZ0qg3MI8D4H&types=message.completed,run.succeeded'
```

### Attachments

`POST /attachments` keeps bytes for a message to carry ([runs-and-threads.md](../guide/runs-and-threads.md#keeping-bytes-nestattachments)),
in either of two forms:

- JSON: `{ data }` (base64) or `{ bytes }` (text, read as `encoding`, `utf8` unless said), one of
  them, with `mediaType?` and `name?`.
- Any other `Content-Type`: the body is the bytes, the type their `mediaType` (told from the bytes
  when it is `application/octet-stream` or missing), and an `X-Attachment-Name` header their name
  (percent-encoded where it is not ASCII).

```sh
curl -H "Authorization: Bearer $NEST_TOKEN" -H "content-type: image/png" \
  -H "x-attachment-name: shot.png" --data-binary @shot.png http://127.0.0.1:3000/attachments
# {"id":"att_...","name":"shot.png","mediaType":"image/png","size":48213,...}
```

A dispatch or a steer then names it: `"attachments": [{ "id": "att_..." }]`.

`GET /attachments/:id` serves the bytes with their type, `X-Content-Type-Options: nosniff` and
`Cache-Control: private, immutable`. What a browser would run on Nest's origin (SVG, HTML, XHTML
and any XML type) is served with `Content-Security-Policy: sandbox` and as a download
(`Content-Disposition: attachment`), so it never runs as a page of Nest's. Its file name there is
its `name`, well formed (a lone surrogate becomes U+FFFD) and its first 200 characters.

## The plain API (`nest.fetch`)

`nest.fetch(request)` is a Web `(Request) => Promise<Response>` handler, to mount in Hono, Bun,
Deno or Node's `http` server:

```ts
const nest = await createNest({ presets: [triage], http: { token: process.env.NEST_TOKEN } });
const response = await nest.fetch(request);
```

Without `http.token`, a request needs a token of `nest.tokens`; any other is refused (`401`) with
what to set.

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
import triage from "./presets/triage/preset.ts";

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

| Helper                     | What it does                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------ |
| `Http.routes(options)`     | Nest's routes, above, behind `Http.guard(options)`                                         |
| `Http.guard(options, ...)` | The checks above as route middleware; `"boundary"` checks `Host` and `Origin` only         |
| `Http.respond(effect)`     | Answers an error with `{ error, tag, reason? }` and its status; logs a 5xx with its causes |
| `Http.awaitRun(run)`       | Waits for the run: `{ run, thread, output, text, model }`                                  |
| `Http.accepted(run)`       | `202 { run, thread, project, preset?, job? }` at once                                      |
| `Http.runState(run)`       | `202 { run, thread, state }` until it ends, then its result or its error                   |
| `Http.serve(routes, opts)` | Node's HTTP server as a layer (`{ port, host }`), needing `Nest`                           |

### Statuses (`Http.respond`)

| Error                                                                                                     | Status                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `InvalidDispatch`, `InvalidOptions`, `InvalidAnswer`, `SignalError`, a body or query that does not decode | `400`                                                                                                                                                                                                        |
| `ProviderError`                                                                                           | `404` (`not_found`), `409` (`taken`), `501` (`no_secrets`), `502` (`secret_failed`, `install_failed`), else `400`                                                                                            |
| `UnknownPreset`, `UnknownRun`, `UnknownRequest`, `UnknownProvider`, `ThreadError` (`not_found`)           | `404`                                                                                                                                                                                                        |
| `ScheduleError`, `FollowError`                                                                            | `404` (`not_found`), else `400`                                                                                                                                                                              |
| `MachineError`                                                                                            | `404` (`not_found`), `409` (`taken`), `424` (`no_credential`, `unauthorized`, `wrong_environment`, `incompatible`), `501` (`no_secrets`, `not_updatable`), `502` (`unreachable`, `setup_failed`), else `400` |
| `ThreadError` (`busy`, `deleted`), `ThreadKeyTaken`, `RunCancelled`                                       | `409`                                                                                                                                                                                                        |
| A body over 1 MiB, an attachment over its store's limit                                                   | `413`                                                                                                                                                                                                        |
| `CheckpointError`                                                                                         | `404` (`missing_checkpoint`), `409` (`unsafe_restore`), `400` (`not_a_repo`), `500`                                                                                                                          |
| `AttachmentError`                                                                                         | `404` (`not_found`), `413` (`too_large`), `400` (`invalid_id`, `invalid_data`), `500`                                                                                                                        |
| `WorkspaceError`                                                                                          | `404` (`not_found`), `409` (`in_use`, `uncommitted`, `teardown_failed`), `400` (`no_directory`, `not_git`, `invalid_ref`, `invalid_repository`), else `500`                                                  |
| `UnsupportedCapability`                                                                                   | `501`                                                                                                                                                                                                        |
| `AuthError`                                                                                               | `400`; `409` (`in_progress`, `not_waiting`); `502` (`failed`)                                                                                                                                                |
| `BudgetSpent`                                                                                             | `402`                                                                                                                                                                                                        |
| `NoResult`, `HarnessError`                                                                                | `502`                                                                                                                                                                                                        |
| `ModelsExhausted`, `RunInterrupted`, `HarnessError` (`cancelled`)                                         | `503`                                                                                                                                                                                                        |
| `HarnessError` (`timeout`, `idle`)                                                                        | `504`                                                                                                                                                                                                        |
| Anything else                                                                                             | `500`                                                                                                                                                                                                        |

An error's body is `{ error, tag, reason? }`: its message, its kind and, where it has one, its
reason (`not_found`, `access_raised`), for a client to act on.

A client reads the message of Nest's own errors, built from their fields; any other error is
answered as `Internal error`, so an agent's stderr or a path never reaches it. A
`CheckpointError`, `AttachmentError` or `WorkspaceError` is answered with words of its `reason`
alone: its own message names a directory on the server (the workspace, the repository, the
attachment store), which a client is not told. The full error is in the server's log for a `5xx`.

## Serving with the CLI

`nest serve` serves `Http.routes`, `/mcp` and your `app.ts` if there is one. It takes the token
from `--token`, else `NEST_TOKEN`, else generates one and prints it with how to call it:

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
