# Follows and signals

"When this is over, tell that thread." A **follow** waits for runs to end, threads to go quiet and
signals to come, then sends its thread one message that says what came of each. A **signal** is
something that happened outside Nest, which your code tells it: a pull request was merged, a deploy
ended, a customer paid. A [job](jobs.md) can wait for one too.

Nothing polls: the transaction that ends the run, or records the signal, is the one that meets the
follow. It is in the store, so it holds when a process stops.

## A dispatch that tells a thread

```ts
await nest.dispatch("deployer", {
  message: "Deploy staging.",
  notify: {
    thread,
    message: "Staging is up or it is not. Check the login page, or say what failed.",
  },
});
```

When the run has ended, however it did, `thread` gets a message with its outcome after yours.

## Follows

```ts
const follow = await nest.follows.create({
  runs: [review.id], // to end, with success or not
  threads: [builder.thread], // to have nothing left to do
  signals: ["github:acme/shop#42:merged"], // to come, from now on
  mode: "all", // or "any": the first of them
  thread, // who is told
  message: "Write the release notes.",
  timeout: "2 days", // then it is told what has come so far
});

await nest.follows.list({ thread, states: ["waiting"] }); // oldest first
await nest.follows.read(follow.id); // `undefined` when there is none
await nest.follows.cancel(follow.id);
```

- A **thread** is over when no run of it is open, nor any run those started, and nothing is still to
  be told to it: a thread whose agent handed work out and will hear of it is not.
- What is over when the follow is made counts, so there is no race with a run that ends just before.
  A signal counts from when the follow is made. One follow names 64 runs, threads and signals at most.
- It tells its thread **once**, as a run with origin `{ kind: "follow", follow }`, when the thread is
  free. Follows of one maker (your code, or one run of an agent) met while it was busy are told in one run. That run is on the models the
  thread ran on last.
- `state` is `waiting`, `met` (its thread is still to be told), `told` (by `run`), `cancelled`, or
  `dropped` (`reason` says why: its thread was archived, say). One that ended is kept a week.

## For an agent

With the [orchestration toolkit](orchestration.md) an agent has `notify_when({ runs?, threads?,
signals?, mode?, message?, timeoutSeconds? })`, and ends its turn instead of asking again and again
whether something is done. It is told on its own thread, by a run in the tree of the run that asked:
under its access, counted against its `maxRuns`, and not once that run was cancelled. `runs` and
`threads` are those it may read: with `read: "project"`, any of its project, whoever started them.
A signal counts from when the agent's run was created, so one that came while it worked is not
missed. A thread has 16 follows of its agent open at most. `cancel_notify` takes one back. An agent with a typed `result` is refused it, since its run's answer is not
a message: it waits with `wait_children`.

Tell the agent which signals your application sends, and how they are named: it cannot list them.

## Signals

```ts
await nest.signal("deploy:staging", { payload: { ok: true, sha }, id: deliveryId });
```

- The name is yours. The jobs and follows of the signal's `project` (Nest's by default) hear it.
- `payload` is JSON, 64 KB of it at most. A thread that is told reads it as text: what a stranger wrote
  in it (a comment on a public repository) is what a stranger says, so give the agent the access you
  would for that.
- `id` is the sender's name for this one: a webhook delivered twice is one signal.
- It is kept a week, for a job that comes to wait for it later.
- Any process may send one: `nest signal <name> [json]`, `POST /signals`, or MCP's `send_signal`. The
  worker's own process acts at once, and another's signal is acted on at the worker's next pass, within 5
  seconds.

### From GitHub

`GitHub.signalsOf(delivery)` gives a webhook's delivery as signals, each named by the pull request's
or issue's key and what happened:

```ts
const github = GitHub.handler({
  secret: process.env.GITHUB_WEBHOOK_SECRET!,
  handle: async (delivery) => {
    for (const { name, ...signal } of GitHub.signalsOf(delivery)) {
      await nest.signal(name, signal);
    }
  },
});
```

| Signal                                       | When                                             | Payload                                      |
| -------------------------------------------- | ------------------------------------------------ | -------------------------------------------- |
| `github:owner/repo#12:merged`                | Its pull request was merged                      | `url`, `sha`, `by`                           |
| `github:owner/repo#12:closed`                | It was closed, merged or not                     | `url`, `by`, `merged`                        |
| `github:owner/repo#12:pushed`                | Its pull request has new commits                 | `url`, `sha`, `by`                           |
| `github:owner/repo#12:checks`                | An app's checks of it ended (each app sends one) | `conclusion`, `sha`, `app`                   |
| `github:owner/repo#12:review`, `...:comment` | Someone reviewed it, or commented                | `body`, `url`, `by`, and `state` of a review |
| `github:owner/repo:deployed`                 | A deployment ended                               | `state`, `environment`, `url`                |

### Where no webhook reaches

A laptop behind a router gets none. A job that looks every so often holds nothing between looks, and
tells the thread as any run does:

```ts
const merged = defineJob({
  name: "until-merged",
  runData: z.object({ pr: z.number() }),
  run: async (job) => {
    for (let look = 1; ; look++) {
      const state = await job.step(`look-${look}`, () => prState(job.runData.pr));
      if (state !== "OPEN") return state;
      await job.sleep(`pause-${look}`, 60_000);
    }
  },
});

await nest.dispatch(merged, { message: "Watch #42", runData: { pr: 42 }, notify: { thread } });
```
