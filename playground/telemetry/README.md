# Nest in Grafana

What a team may already run (OpenTelemetry's collector, Tempo, Prometheus, Loki and Grafana), and a
Nest that sends it everything with [`otlp()`](../../docs/guide/observability.md#send-it-to-a-collector).
It needs Docker, and no login: the agents are scripted.

```sh
pnpm --filter @nest/telemetry-stack up              # the stack, on this machine alone
pnpm --filter @nest/telemetry-stack start --for 60  # the scenarios, over and over for a minute; without it, once
pnpm --filter @nest/telemetry-stack check           # is all that they did in it?
pnpm --filter @nest/telemetry-stack down
```

The check needs that minute: a rate is made of two exports of one process, and a single round has one.

Then open the dashboard, <http://localhost:3001/d/nest>, or a trace from it. `start --real` adds a turn of
Claude Code's cheapest model, on your own sign-in.

| File                     | What it is                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `compose.yaml`, `*.yaml` | The stack. The collector is all that a Nest knows of                                                       |
| `grafana/`               | Its data sources, with links from a trace to its logs and back, and the dashboard, to take to yours        |
| `scenarios.ts`           | A run, a delegation over two providers, a failover, an outage, failing tools, an approval, a job, a cancel |
| `shop.ts`                | A service that is no Nest: the run it asks for over HTTP is in its trace                                   |
| `check.ts`               | Asks Tempo, Prometheus, Loki and every panel for what should be there                                      |

Tempo finds a trace by search some 30 seconds after it was sent, and by its id at once. Nothing is kept
once the stack is down. Prometheus counts from a process's second export on: a bar for one that lived for
seconds is short of what it did, and the figures above the charts are nearer.
