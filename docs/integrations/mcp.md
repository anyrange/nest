# MCP server

Nest is an MCP server too, so an outside agent (Claude Code, Codex) can list agents and the harnesses with their models, start threads (with an agent or Nest's own, on a model and effort it names), steer and wait for runs, answer requests, cancel runs, read threads and events, and schedule runs and manage the schedules.

The tools are the client tools of Nest's [toolkits](../guide/toolkits.md): the built-in `orchestration`
and `schedules` toolkits (23 tools), and a host's own toolkits' tools whose audience is a client.
Their handlers are in the core, the same an agent inside a run is served with its own, narrower
scope ([orchestration.md](../guide/orchestration.md)); `@anyrange/nest/mcp` is only their transport. An MCP client
acts as `{ kind: "agent", id: "mcp" }` and reaches every project. `Mcp.toolSet(nest)` is the tool
set, and `nest.tools({ actor, project? })` the same for any caller.

Two transports serve the same tools:

- **stdio** (`nest mcp` / `Mcp.serveStdio(nest)`) — for local agents; no token required.
- **Streamable HTTP** (`nest serve` at `/mcp` / `Mcp.handler` / `Mcp.routes`) — requires a bearer token.

## Connect a local agent (stdio)

```sh
claude mcp add nest -- nest mcp --root /path/to/project
codex mcp add nest -- nest mcp --root /path/to/project
```

Or pass an MCP config JSON file to a single `claude -p` run:

```json
{
  "mcpServers": {
    "nest": {
      "command": "nest",
      "args": ["mcp", "--root", "examples/project"]
    }
  }
}
```

```sh
claude -p --model haiku --mcp-config nest-mcp.json \
  --allowedTools "mcp__nest__start_thread,mcp__nest__wait_run" \
  "Start a triage run for 'nest serve crashes on invalid JSON', wait for it, and print its output."
```

## Over HTTP

`nest serve` mounts `/mcp` behind the token and checks of Nest's other routes
([http.md](http.md#who-may-call-them)): one token, from `--token`, `NEST_TOKEN` (or its old name
`NEST_MCP_TOKEN`), or generated and printed.

```sh
NEST_TOKEN=$(openssl rand -hex 32) nest serve --root . --port 4317
```

- Clients must send `Authorization: Bearer <token>` (compared in constant time). Missing or
  invalid tokens receive `401` with `WWW-Authenticate: Bearer`.
- A request with a browser `Origin` the server did not allow is refused with `403`, token or
  not, and so is one whose `Host` it does not answer for.
- `start_thread`, `schedule_run` and `update_schedule` over HTTP may lower an agent's access but not raise it,
  unless the server allows it (`--raise-access`); over stdio (`nest mcp`), a local user's, they
  may.
- `nest serve` binds `127.0.0.1` by default; put TLS in front of it before exposing to another host.

### Programmatic mounting (`@anyrange/nest/mcp`)

Plain API:

```ts
import * as Mcp from "@anyrange/nest/mcp";

// (Request) => Promise<Response>, with the checks nest.fetch makes
const mcpHandler = Mcp.handler(nest, {
  token: process.env.MY_MCP_TOKEN!,
  allowedHosts: ["nest.internal"], // the names it is reached by, beside loopback ones
});

await Mcp.serveStdio(nest);
```

Effect API:

```ts
import * as Config from "effect/Config";
import * as Layer from "effect/Layer";
import * as Mcp from "@anyrange/nest/mcp";

export default Layer.mergeAll(
  myRoutes,
  Mcp.routes(Config.Redacted("MY_MCP_TOKEN"), { allowedHosts: ["nest.internal"] }),
);
```

## Tools reference

All tools have JSON Schemas (`inputSchema`, `outputSchema`) and answer with `structuredContent`
and the same as JSON text. An input that does not decode is answered with what is wrong with each
field.

| Tool               | Input                                                                                                                                                                                                                                                                                                                                                           | Returns                                                                                                                                                                                                                                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_agents`      | `{}`                                                                                                                                                                                                                                                                                                                                                            | `{ agents }`: `name`, `description`, the `result` and `data` JSON Schemas (or `null`), `workspace`                                                                                                                                                                                                      |
| `list_harnesses`   | optional `refresh`                                                                                                                                                                                                                                                                                                                                              | `{ harnesses }`: the catalog, each harness available or why not, its version, sign-in, default model, models with their efforts, access table ([harnesses.md](../guide/harnesses.md#discovery-and-the-catalog))                                                                                         |
| `start_thread`     | `message`, optional `agent` (default: Nest's own), `key`, `project`, `title`, `data`, `attachments`, `idempotencyKey`, `supersede`, `model` with `effort` or `models`, `instructions`, `access` (a level, or `{ level?, network?, shell?, enforce? }`), `permissions`                                                                                           | `{ run, agent, project, thread, state }` at once. With `key`, the key's thread gets the message                                                                                                                                                                                                         |
| `send_message`     | `thread` (its id), `message`, optional `attachments`, `idempotencyKey`, `supersede`                                                                                                                                                                                                                                                                             | `{ run, agent, project, thread, state }` at once. Fails for a thread that does not exist                                                                                                                                                                                                                |
| `steer_run`        | `run`, `message`, optional `attachments`, `idempotencyKey`, `queue`                                                                                                                                                                                                                                                                                             | `{ steer, outcome, run?, reason? }` with `accepted`, `queued` (includes the next run id), `not_taken` (with `queue: false`), `uncertain` or `cancelled`. Without `raiseAccess`, refused for a run dispatched with more than its agent's own. Reuse the key on the same run to get the original outcome. |
| `wait_run`         | `run`, optional `timeoutSeconds` (default `60`, at most `600`)                                                                                                                                                                                                                                                                                                  | The run's status: `state`, `done`, `pending`, and `model`, `output`, `text` or `error` once it has ended. Early when a request waits                                                                                                                                                                    |
| `read_run`         | `run`, optional `events` (default `20`, at most `200`)                                                                                                                                                                                                                                                                                                          | The run's status (`ref`, `problems`, `pausedUntil`, `usage`), its last stored events, and its `pending` requests                                                                                                                                                                                        |
| `answer_request`   | `request`, and one of `outcome` (`allow_once` \| `allow_always` \| `reject`, with an optional `reason`) or, for a question, `answers` (by each question's id: an option's id, a text, or a list of them)                                                                                                                                                        | `{ request, outcome }`: the outcome given, or `answered`. A client limited to a project answers only its requests                                                                                                                                                                                       |
| `cancel_run`       | `run`, optional `reason`                                                                                                                                                                                                                                                                                                                                        | The run's status once it has ended                                                                                                                                                                                                                                                                      |
| `list_threads`     | optional `agent`, `project`, `archived`                                                                                                                                                                                                                                                                                                                         | `{ threads }`: each thread's id, agent, project, key, title, status, runs, last run, workspace                                                                                                                                                                                                          |
| `read_thread`      | `thread` (its id)                                                                                                                                                                                                                                                                                                                                               | `{ thread, runs, transcript }`                                                                                                                                                                                                                                                                          |
| `list_events`      | optional `after` (a `gseq`), `project`, `thread`, `run`, `types`, `limit` (default `100`, at most `1000`)                                                                                                                                                                                                                                                       | `{ events }`: stored events in order. Give the last `gseq` as `after` to page on                                                                                                                                                                                                                        |
| `notify_when`      | `thread` (who is told), some of `runs`, `threads`, `signals`, optional `mode`, `message`, `timeoutSeconds`                                                                                                                                                                                                                                                      | `{ follow, state, thread }` ([follows](../guide/follows.md))                                                                                                                                                                                                                                            |
| `cancel_notify`    | `follow`                                                                                                                                                                                                                                                                                                                                                        | `{ follow, state, thread }`                                                                                                                                                                                                                                                                             |
| `send_signal`      | `name`, optional `payload` (JSON), `project`, `id`                                                                                                                                                                                                                                                                                                              | `{ signal, name, at }`                                                                                                                                                                                                                                                                                  |
| `schedule_run`     | `agent`, `message`, one of `at` (ISO), `everySeconds`, `cron` (with `timezone`), optional `name`, `context`, `thread`, `key`, `project`, `until`, `maxExecutions`, `overlap`, `misfire`, `retry` (`max`, `delaySeconds`), `suspendAfter`, `notify`, `timeoutSeconds`, `model`, `options`, `models`, `instructions`, `workspace`, `ref`, `access`, `permissions` | The schedule: `id`, `nextRunAt`, ... ([schedules](../guide/runs-and-threads.md#schedules))                                                                                                                                                                                                              |
| `list_schedules`   | optional `project`, `thread`, `name`                                                                                                                                                                                                                                                                                                                            | `{ schedules }`, oldest first                                                                                                                                                                                                                                                                           |
| `cancel_schedule`  | `schedule` (its id)                                                                                                                                                                                                                                                                                                                                             | `{ schedule, deleted }`                                                                                                                                                                                                                                                                                 |
| `update_schedule`  | `schedule`, and what changes of `schedule_run`'s; `null` takes a setting away                                                                                                                                                                                                                                                                                   | The schedule                                                                                                                                                                                                                                                                                            |
| `pause_schedule`   | `schedule`                                                                                                                                                                                                                                                                                                                                                      | The schedule                                                                                                                                                                                                                                                                                            |
| `resume_schedule`  | `schedule`                                                                                                                                                                                                                                                                                                                                                      | The schedule                                                                                                                                                                                                                                                                                            |
| `trigger_schedule` | `schedule`                                                                                                                                                                                                                                                                                                                                                      | The execution, which the worker starts                                                                                                                                                                                                                                                                  |
| `schedule_history` | `schedule`, optional `limit` (20)                                                                                                                                                                                                                                                                                                                               | `{ executions }`, the latest first                                                                                                                                                                                                                                                                      |

## Typical flow

1. `start_thread` (or `send_message` for a thread you have) for a `run`.
2. `wait_run` until `done: true`.
3. When `pending` is not empty (`permissions: "ask"`), look at each request and `answer_request`
   it, then `wait_run` again.
4. Read `output` (in the schema `list_agents` gave) once `state` is `succeeded`.

Every tool reads and writes the store, so with a SQLite store (a project's default) a run started
by `nest serve` can be read, answered or cancelled from `nest mcp`, and a `nest mcp` beside a
`nest serve` is a client of the server's worker.
