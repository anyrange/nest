# Nest on another machine

`connectNest` gives an app the calls of a Nest that runs somewhere else: on a server, a
workstation, a container. That machine has a whole Nest of its own (its store, worker, providers,
sign-ins and worktrees) and does all the work; a client holds only where it is. A run goes on when
the client's laptop sleeps, and any client finds it again.

```ts
import { connectNest } from "@anyrange/nest/remote";

const box = await connectNest({ url: "http://127.0.0.1:4317", token });
const run = await box.dispatch({ message: "Review the change." });

for await (const event of run.events()) {
  // The run's events, as they come, through any number of dropped connections.
}
const result = await run.wait();
```

Your app's users install your app, not Nest: what runs on the other machine is your app's own
server, with Nest inside it.

## The server

Any server that serves Nest's routes ([http.md](http.md)) is one to connect to: `nest.fetch`
mounted in your own, `Http.routes`, or `nest serve`. Keep it on loopback and reach it through an
SSH tunnel, or put it on a private network or behind TLS.

```ts
import { createServer } from "node:http";
import { createNest } from "@anyrange/nest";
import { sqlite } from "@anyrange/nest/storage/sqlite";

const nest = await createNest({
  presets: [review],
  storage: sqlite("/var/lib/my-app/nest.db"),
  http: { token: process.env.MY_APP_TOKEN },
});
// Serve `nest.fetch`, and your app's own routes beside it.
```

```sh
ssh -N -L 4317:127.0.0.1:4317 box
```

Give it a store on disk: with `memory()`, a restart is another environment with no history.

### A token for each client

`nest.tokens` makes a bearer token for each client, so that one can be taken away without the
others. The store keeps a hash of it: `create` is the only time it is given.

```ts
const { id, token } = await nest.tokens.create({ label: "Sam's laptop" });
await nest.tokens.list(); // [{ id, label, createdAt, access?, machines? }]
await nest.tokens.revoke(id); // true: its open feeds end within seconds
await nest.tokens.verify(given); // for your own routes: whose it is, or undefined
```

Nest's routes and `/mcp` take them beside `http.token`. One does not expire. With the CLI:
`nest token add <label>`, `nest token ls`, `nest token rm <id>`.

### What a token lets its holder do

```ts
await nest.tokens.create({ label: "Wall display", access: "read" });
await nest.tokens.create({ label: "Sam's phone", access: "use", machines: ["box"] });
```

| `access`         | What it opens                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `ingest`         | Sending [telemetry](../guide/observability.md#send-yours-to-it) to `/otlp`, and nothing else: it reads nothing |
| `read`           | Every `GET`: threads, runs, events, files. Nothing that changes anything                                       |
| `use`            | That, and work: dispatch, steer, answer, cancel, change threads and schedules, and `/mcp`                      |
| `full` (as made) | That, and what [`manage`](http.md#providers-and-sign-ins) opens: providers, sign-ins, machines                 |

`machines` names the [other machines](#one-nest-for-many-machines) it reaches through this Nest, or
is `"all"`, those added later too. Without it, it reaches none.

Who may dispatch may have an agent work with all that a preset there allows. And whoever has a `full`
token where `manage` is on may run any program on that machine, so for such a one `machines` keeps
order and is no wall: give `use` to a device you may lose.

Your own routes beside Nest's ask who calls, and hold them to it:

```ts
const caller = await nest.tokens.caller(request); // the standard Request
if (caller === undefined) return new Response("", { status: 401 });
if (caller.access === "read" && request.method !== "GET") return new Response("", { status: 403 });
```

An `ingest` token is no caller of your routes: it gives `undefined`, though `verify` knows it.
It takes all that Nest's routes take, and so a request another Nest passed on; `verify` knows
tokens alone, and would take such a request for that Nest's own.

## The client

| Option        | What it is                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| `url`         | Where the routes are: `http://box:3000`, or `https://box.example/nest` where they are mounted                   |
| `token`       | One of `nest.tokens`, or the server's own                                                                       |
| `environment` | The id that must answer: keep `box.environment.id` and give it the next time. It is asked for without the token |
| `app`         | Where the app's own routes are, when not at `url`'s origin: `machines.connect` gives it                         |
| `headers`     | Headers for each request, as a proxy in front of the server may need                                            |
| `fetch`       | The `fetch` to use, in place of the platform's                                                                  |

`connectNest` fails unless a Nest answers there that speaks this client's version of the routes
and takes the token. `environment` guards against an address that has come to mean another machine
(a reused IP, a port forwarded elsewhere): connecting, and each time a feed connects again, the
client asks who answers before it sends the token. Every other call names the environment it is
for, and another Nest refuses it before it does anything.

What it gives has the calls of a `Nest` in the same process, so code written for one takes the
other, but for:

- `dispatch` takes what it takes there, a `result` too, which is typed, and checked against its schema
  here. A preset is one the server has, by its name or its value. `tools` and `check` are code, so they
  cannot be sent: give them to a preset or a toolkit there. Nor can a worktree's `auth`, `copy`, `setup`, `teardown`, `directory`, `mirrors` or
  `mirrorTimeout`.
- A dispatch is held to its preset's own access (`read`, without one) unless the server has `raiseAccess`
  ([http.md](http.md#who-may-call-them)).
- A message, with attachments given inline, is at most 1 MiB: keep larger ones with
  `attachments.put` first, and name them by `id`.
- `machines.kinds()` is a Promise, and adding or removing one is for a server that allows it.
- `harnesses` has names alone, and there is no `tokens`: letting clients in is for your own routes,
  behind your own checks.
- `providers` and `auth` work where the server lets its clients set providers up and sign them in
  (`http: { manage: true }`, [http.md](http.md#providers-and-sign-ins)), and are `refused` where it
  does not. `providers.kinds()` is a Promise.
- `environment` is a value, and `close()` ends what this client waits for, not the Nest there.

`box.fetch("/api/projects")` calls your app's own routes on the same server with the same token. It
refuses any other origin, and gives you a redirect rather than follow it. Nest's own calls do not
follow one either: give the address Nest is at.

`@anyrange/nest/remote` loads nothing of Node, so a page in a browser can be the client: name its
origin in the server's `allowedOrigins`.

## When the connection drops

- **Events.** `events`, `runs.follow` and `run.events` connect again and go on after the last
  stored event they gave, with none lost and none twice. The live deltas of the time between are
  not sent again; the items they belonged to come whole when they are stored. The pauses go from a
  quarter of a second to ten, and end as soon as any other call gets an answer. A connection that is
  silent for a minute is taken for dead.
- **`changes`** tells every kind anew after a break, since any may have changed in it, and
  `auth.watch` the state as it is then.
- **`run.wait()`** goes on waiting, and gives the answer once it can be asked for.
- **A call that changes something is sent once.** It fails with `unreachable` when no answer came,
  which leaves open whether it was done. To send a dispatch or a steer again safely, give it an
  `idempotencyKey`.
- **A call may take long.** While one has no answer the client asks every 20 seconds whether the
  server is there, and the call fails with `unreachable` if that is not answered within a minute.

Failures of the connection are a `NestError` with the `tag` `RemoteError` and one of these as
its `reason`. An error of Nest's own (`UnknownRun`, `InvalidDispatch`, ...) has the tag and reason
it has in the same process.

| `reason`              | What happened                                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unreachable`         | No answer, the connection broke before it came, or a proxy says the server is not there (`502` to `504`). Feeds and `wait` go on trying; everything else fails |
| `machine_unreachable` | The main Nest answers, and the [machine](#one-nest-for-many-machines) behind it does not. As `unreachable` in all else                                         |
| `unauthorized`        | No token, or not one the server takes: a revoked one ends its feeds with this                                                                                  |
| `wrong_environment`   | Another Nest answers there than `environment`, or than the one it was connected to                                                                             |
| `refused`             | What answers there, not Nest, says no: a proxy's error page, or a redirect                                                                                     |
| `incompatible`        | No Nest, or one whose routes are of another version: update the older one                                                                                      |
| `history_lost`        | The server's events end before the feed's last one: its store was replaced. Read what you show again, and follow from there                                    |

## Several machines

One client is one machine. An app that has several holds one client for each, by its environment's
id, and shows them together: ids (`thr_...`, `run_...`) are random, so they do not meet, but an
event's `gseq` is its own store's.

### One Nest for many machines

Each device need not know every machine. Make one Nest the main one, and have it reach the others:
a phone, a laptop and a desktop then hold one address and one token each, and the machines are open
to the main Nest alone.

```ts
const nest = await createNest({
  storage: sqlite("/var/lib/my-app/nest.db"),
  secrets, // where the machines' tokens are kept: your keychain or secret manager
  http: { token: process.env.MY_APP_TOKEN },
});

await nest.machines.add("box", {
  settings: { url: "https://box.internal/nest" },
  token: { secretValue: boxToken }, // or { secret: "env:BOX_TOKEN" }
});
```

A machine is kept once its Nest has answered and let this one in, by the id of its environment: when
another turns up at the address, it is sent no token and asked nothing. The store keeps where it
is and a reference to its token, never the token.

A client asks the main Nest for a machine, and has the calls of a `Nest` for it:

```ts
const main = await connectNest({ url: "https://nest.example", token: phoneToken });

await main.machines.list(); // [{ id: "env_...", name: "box", kind: "url", addedAt }]
const box = await main.machines.connect("box");
const run = await box.dispatch({ message: "Review the change." });
await box.fetch("/api/projects"); // your app's own routes there
```

The run is the box's: its store, providers, sign-ins and files. The main Nest passes each request on
as it comes, feeds and bytes too, with its own token for the box in place of the client's, and keeps
nothing of it. On the main Nest itself, `nest.machines.connect("box")` gives the same.

- **What the client may do goes with it.** The box holds the request to the lesser of the client's
  access and the main Nest's token there, and writes down who asked (`{ kind: "user", id, label }`).
- **It goes one step.** What was passed on to a machine is not passed on from there.
- **Revoking the client's token** ends its feeds from the machines too, within seconds. So does
  `machines.remove`, for everyone's: what runs there goes on.
- **`machine_unreachable`** says the main Nest is there and the machine is not; `unreachable`, that
  the main one is not. Feeds and `wait` go on trying after either.

| Call                               | What it does                                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `machines.add(name, input)`        | Reaches one and keeps it. Throws a `MachineError`: `unreachable`, `unauthorized`, `taken`, ... |
| `machines.list()`, `read(machine)` | Those kept, by name; one by its name or id                                                     |
| `machines.status(machine)`         | Asks it now: `{ state: "ready" }`, or why not, with a `detail`                                 |
| `machines.connect(machine)`        | Its Nest. A way there that dropped is opened anew when it is next needed                       |
| `machines.remove(machine)`         | Forgets it, and its token                                                                      |
| `machines.kinds()`                 | The ways there are to reach one, with the settings each takes: a form for a settings page      |

`machines.update(machine)` is for a kind that brings the server up, as `ssh` does.

An agent of the main Nest may hand work to a machine, where its host lets it:
[a child on another machine](../guide/delegation.md#a-child-on-another-machine).

Over HTTP a client adds and removes machines with a `full` token where the server has
`manage` ([http.md](http.md#other-machines)).

### A machine with nothing but SSH

A machine you can `ssh` into needs no setting up. Give its host, and the main Nest puts a server
there, starts it, and reaches it through a tunnel of its own:

```ts
await nest.machines.add(
  "box",
  { kind: "ssh", settings: { host: "me@box.example" } },
  { onProgress: console.log }, // "Connecting to me@box.example", "Starting its server", ...
);
await nest.machines.update("box"); // to the version this Nest is of
```

It runs the system's own `ssh`, so your config, keys, agent and jump hosts are used as they are.
`ssh <host>` has to work without asking for anything: connect once by hand to accept a new host's
key, and use an agent for a key with a passphrase. The machine may run Linux with glibc or macOS.
Without Node 22.18 or newer there, it gets one from nodejs.org, checked against its published hash
(`NODEJS_ORG_MIRROR` names another place).

By itself the server is `nest serve --manage` of the main Nest's own version, from npm, in the folder
that `directory` names (the home folder when left out). Your app gives its own instead: a directory
with its server bundled, which is copied there.

```ts
import { createNest } from "@anyrange/nest";
import { ssh } from "@anyrange/nest/remote/ssh";

const nest = await createNest({
  machineKinds: {
    ssh: ssh({
      name: "my-app", // its own place there
      server: { files: "/opt/my-app/server", entry: "main.js" },
      path: "/nest", // where Nest's routes are on it
    }),
  },
});
```

`server` may be a function that makes it, called when a machine is first reached. It is run with Node and given `HOST` and `PORT` to listen on, the `NEST_TOKEN` it has to take
(`http.token`), and `NEST_DATA`, a directory for its store.

- **What is there** is in `~/.nest/servers/<name>`, for that account alone to read: the server's
  versions, its data, `server.log`, the token (made there, and never written down here) and Node.
- **It listens on that machine's loopback alone.** No port is opened, there or in a firewall.
- **It goes on without you**: with the main Nest closed, the tunnel cut, or the laptop asleep. When the
  server itself has ended, as after a restart of the machine, the next request starts it again. Runs
  that were at work are then taken up as after any restart
  ([runs-and-threads.md](../guide/runs-and-threads.md)).
- **It has the `PATH` of a login shell there**, so the agents a person has in a terminal are there
  for it. Sign them in there, or with `box.auth` from here.
- **`update`** is refused while runs are at work there, unless `force`. When the new server does not
  start, the one before it is started again, and the error has the end of its log. A server that has
  ended is started at the main Nest's version without being asked.
- **`machines.remove`** forgets it and stops nothing. To be rid of it, end the process that
  `state.json` there names, and delete the directory.

### Your own way to reach one

A `machineKinds` option adds one, such as a virtual machine to start: `open` gives the address, and
is asked for it again once it closed.

```ts
import { createNest, MachineProblem } from "@anyrange/nest";
import type { MachineKind } from "@anyrange/nest";

const vm: MachineKind = {
  label: "Virtual machine",
  fields: [{ name: "vm", label: "Name", required: true }],
  open: async ({ settings, progress, signal }) => {
    progress("Starting it");
    const started = await start(settings.vm, signal);
    if (started === undefined)
      throw new MachineProblem("setup_failed", "There is no such machine.");
    return { url: started.url, token: started.token, closed: started.exited, close: started.stop };
  },
};
const nest = await createNest({ machineKinds: { vm } });
```

## In Effect

```ts
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Remote } from "@anyrange/nest/remote";

const program = Effect.gen(function* () {
  const box = yield* Remote.connect({ url: "http://127.0.0.1:4317", token: Redacted.make(token) });
  const run = yield* box.dispatch({ message: "Review the change." });
  return yield* run.await;
}).pipe(Effect.provide(FetchHttpClient.layer));
```

It fails with `Remote.RemoteError` (`reason`, and for one the server refused `tag` and `problem`),
and with `Remote.RunNotSucceeded` for a run that came to no result. `box.http` is an `HttpClient`
for your app's own routes.
