# Models and failover

A model is a selection: the provider that runs it, the model as that provider names it, and its settings.

```ts
{ provider: "claude", model: "claude-opus-5-5", options: { effort: "high" } }
```

- `provider` is a name of one of Nest's [providers](providers.md): the built-in `claude`, `codex`, `antigravity` and `pi`, and those you or a person added (`claude-work`).
- `model` is an id the catalog lists, or one of its aliases (Claude Code's own `opus`, for the Opus it runs now). `"default"` is the provider's own default, whichever that is when the run starts.
- `options` are the model's settings, by the ids the catalog gives them ([below](#model-settings)).

It has this shape everywhere: in a dispatch, a preset, a saved list, the run's record, its events and the catalog. No string stands for one, but in the CLI, where a person types `claude/claude-opus-5-5@high`. `nest catalog` lists what there is.

## The model a dispatch runs on

`model` is one selection, or a list, tried in order, or a [saved list](#saved-lists) by its name:

```ts
await nest.dispatch({ message, model: { provider: "codex", model: "default" } });

await nest.dispatch({
  message,
  model: [
    { provider: "claude", model: "claude-opus-5-5", options: { effort: "high" } },
    { provider: "codex", model: "default" }, // when Claude is at its limit
  ],
});

await nest.dispatch({ message, model: { list: "router" } });
```

It may say nothing. The first of these that says something is the run's list:

1. the dispatch's `model` (`nest run --model ... --effort ...`);
2. on a thread that goes on with no preset named, what its last run ran on;
3. the preset's `model`;
4. Nest's own (`createNest({ model })`, `defineConfig({ model })`);
5. the saved list `default` (`nest.models`, or its first alone through `nest.defaultModel` and `nest model set`);
6. else the default model of the first provider the catalog finds available, in Nest's order (yours, then `claude`, `codex`, `antigravity`, `pi`).

Each named model is checked against the catalog when the run is dispatched, and `InvalidDispatch` says what there is instead:

| `reason`                | When                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `invalid_model`         | It is no selection, list or saved list, such as a string                           |
| `unknown_provider`      | Nest has no provider of that name                                                  |
| `unknown_model`         | The catalog lists the provider's models, and this is not the id or an alias of one |
| `invalid_model_options` | A value the setting does not take (an effort the model does not have)              |
| `no_provider`           | No model is named and no provider is available: why each is not                    |

The run records the catalog's id. Where the catalog lists no models (a provider without `discover`, or one that is not available now), the model is passed to the provider as given.

## The saved default

A choice of model that outlives the process, for a settings screen or a person at a shell:

```ts
await nest.defaultModel.set({
  provider: "claude",
  model: "claude-opus-5-5",
  options: { effort: "medium" },
});
await nest.defaultModel.get(); // that selection, or undefined
await nest.defaultModel.clear();
```

```sh
nest model set claude/claude-opus-5-5@medium
nest model get
nest model clear
```

- `set` checks the model as a dispatch's is, and fails the same way. It returns what it saved, by the catalog's id.
- The store keeps it, one for the whole store: in `sqlite(file)` every process on the file has the same one, and in `memory()` it is gone when Nest closes. The CLI's is in the project's `.nest/nest.db`.
- A run takes its model when it is dispatched: a change applies to the next dispatch, and to a schedule's next firing.
- A preset, or a `createNest`, that names a model goes before it.

## Saved lists

Lists of models kept in the store by names of your own, for a settings screen that says which models route, review or write titles:

```ts
await nest.models.set("router", [
  { provider: "claude", model: "claude-haiku-5-5", options: { effort: "low" } },
  { provider: "codex", model: "default" },
]);
await nest.dispatch({ message, model: { list: "router" } });

await nest.models.get("router"); // the list, by the catalog's ids, or undefined
await nest.models.list(); // { router: [...], default: [...] }
await nest.models.remove("router");
```

```sh
nest models set router claude/claude-haiku-5-5@low codex
nest models list
nest models clear router
```

- Whatever takes a `model` takes `{ list: name }`: a dispatch, a preset, `createNest`, a schedule, `POST /dispatch`. The list is read when a run is dispatched, so a change applies to the next one.
- A name no one has saved says nothing: the next level is asked (the preset's, Nest's, `default`, the first available provider). So a preset may name a list before anyone has chosen its models.
- `set` checks every model as a dispatch's is. One whose provider or model goes later is passed over while another of the list is left; with none left, the dispatch fails as it would have for the first.
- `default` is the list of a dispatch that names no model. `nest.defaultModel` is its first model, and `defaultModel.set` makes the list of that model alone.
- `nest.models.setFavorites([{ provider: "claude", model: "claude-opus-5-5" }])` and `favorites()` keep the models a person marked, without settings, for a picker to put first. Nest itself does nothing with them.

## Failover

Nest tries models in order. Failover triggers on these `HarnessError` kinds:

| Kind          | Meaning                                                          |
| ------------- | ---------------------------------------------------------------- |
| `usage_limit` | Out of quota or rate-limited                                     |
| `auth`        | Not signed in or expired credentials                             |
| `provider`    | Provider, agent process, or unknown model failure                |
| `timeout`     | Turn exceeded `turnTimeout` (default 30 minutes per prompt)      |
| `idle`        | The provider said nothing for `idleTimeout` (default 10 minutes) |

- `cancelled` stops the run immediately without failing over.
- `idle`: every event a provider sends (a message delta, a tool call, usage, a mode change) starts the idle time again; time waiting for an approval (`permissions: "ask"`) or inside one of Nest's tools (the run's own, a toolkit's, `submit_result`) does not count. The dispatch's `idleTimeout` wins over the preset's, which wins over Nest's.
- A model whose provider the worker does not have (it was removed since the dispatch, or the dispatch came from a client with other providers) is skipped, as an attempt of kind `unknown_provider` ([providers.md](providers.md#changing-providers-while-nest-runs)).
- A model whose provider cannot hold the run's access is skipped under `enforce: "strict"` (an attempt of kind `access`); a dispatch that no model of its list can hold is refused at once ([presets.md](presets.md#what-holds-it)).
- When a fallback model takes over, it is told the thread so far, with what the failed model had already said and done in this turn, and goes on from there. A fallback on a provider that has a session on the thread goes on in that session, and is told only what it missed ([Changing models on a thread](runs-and-threads.md#changing-models-on-a-thread)).
- If every model fails, the run settles as `failed` with `reason: "models_exhausted"` (`ModelsExhausted` in `@anyrange/nest/effect`) and per-model `attempts`.

### Leaving a plan early

Nest uses a model until its limit. When to leave one before that is your app's to say: read what is left, and give the dispatch its list in that order.

```ts
const plans = await nest.usage.limits(); // from a short-lived cache
const isNearlyUsed = (name: string) =>
  plans.some(
    ({ provider, usage }) =>
      provider === name &&
      usage.available &&
      usage.windows.some(({ usedPercent }) => usedPercent >= 90),
  );

const models: ReadonlyArray<ModelSelection> = [
  { provider: "claude", model: "claude-opus-5-5" },
  { provider: "codex", model: "gpt-6.1-sol" },
];
await nest.dispatch({
  message: "Hello",
  // The nearly used ones last, not out: they are still better than a run that fails.
  model: models.toSorted(
    (a, b) => Number(isNearlyUsed(a.provider)) - Number(isNearlyUsed(b.provider)),
  ),
});
```

## Rate-limit cooldowns and pausing

When a model fails with `usage_limit`:

1. A limit of the whole account (`five_hour`, `seven_day`, `monthly`) rests every model of its provider, and one of a model's own week (`seven_day_opus`) that model alone. Which it was is the provider's word (`HarnessError.window`, or the turn's `usage.limit.window`), else what its [plan usage](providers.md#plan-usage) says at that moment; not known, it is the model alone.
2. It cools down until `resetsAt` (from `HarnessError.resetsAt` or the turn's `usage.limit.resetsAt`, capped at 7 days), or for `cooldownMillis` (default 5 minutes) if no reset time is reported.
3. Subsequent runs skip cooling models.
4. If **all** models in a run's list are cooling, the run pauses instead of failing:
   - Emits `run.paused` (`{ reason: "usage_limit", until }`), and both the run and thread report status `paused`.
   - At the earliest reset time, emits `run.resumed` and retries the model list.
   - `maxPause` caps total pause time per run (default 6 hours; set `0` to disable pausing; a dispatch may say its own). If the earliest reset exceeds the remaining `maxPause`, the run fails with `models_exhausted`.
   - A paused run holds no process: the store has its resume, which whichever process is the worker at `until` works.
   - Which models are cooling is kept in the store (`model_cooldowns`): a new worker, or another process's, skips them too.

What is passed over, and taking it back (a limit was raised, or bought out of):

```ts
await nest.cooldowns.list();
// [{ provider: "claude", until: "2026-12-24T18:00:00.000Z", window: "five_hour" }]: the whole account,
// or with a `model`: that one alone
await nest.cooldowns.clear({ provider: "claude" }); // every model of the provider; with a `model`: that one; nothing: all
```

`clear` has the runs that were paused for those models go on at once. A provider that is signed in or out through `nest.auth` starts with none. `nest limits` prints them, and `nest limits --clear claude` ends them.

### Auto-resume

A run goes on by itself once its limit resets, for resets within `maxPause`. What an app needs for a setting of its own, and a banner on a thread:

```ts
// The person's setting, read at each dispatch. A weekly limit takes days to reset.
const run = await nest.dispatch({ thread, message, maxPause: autoResume ? 7 * 86_400_000 : 0 });

const { state, pausedUntil } = await run.status(); // "paused": say when it goes on
await run.cancel(); // do not go on
await nest.cooldowns.clear({ provider: "claude" }); // go on now
```

With `maxPause: 0`, or a reset further away than it allows, the run fails with `models_exhausted`, and its `attempts` say `until` when each model is passed over: the reset, or `cooldownMillis` from then where the provider gave none. To go on later all the same, for one a person asks for after the fact, schedule the thread's next message:

```ts
const settled = await run.wait();

if (settled.status === "failed") {
  const [at] = settled.attempts.flatMap(({ until }) => until ?? []).toSorted();
  if (at !== undefined) {
    await nest.schedules.create({
      name: "Continue",
      thread: run.thread,
      message: "Continue where you left off.",
      at,
    });
  }
}
```

The schedule is in the store, so it outlives the process; `nest.schedules.remove(id)` takes it back.

### Timing options on `createNest` / `Nest.layer`

| Option           | Default         | Description                                                                                                               |
| ---------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `turnTimeout`    | `1800000` (30m) | Max time per prompt (ms in `@anyrange/nest`, `Duration.Input` in `@anyrange/nest/effect`). Also overridable per dispatch. |
| `idleTimeout`    | `600000` (10m)  | Max time a turn may go without an event; `0` never. Also on a preset and a dispatch.                                      |
| `cooldownMillis` | `300000` (5m)   | Fallback cooldown when a provider reports no `resetsAt`                                                                   |
| `maxPause`       | `21600000` (6h) | Max total wait time for rate-limit resets (`0` disables pause). Also on a dispatch.                                       |

## What a provider can run

`nest.catalog()` lists each provider's models without a model turn: their ids, labels, aliases and settings, with the defaults where the provider says them, and the model it runs when none is named. Claude Code and Codex are asked through their own CLIs, Pi through its RPC, any other ACP agent through `session/options`. See [providers.md](providers.md#discovery-and-the-catalog).

## Model settings

A selection's `options` are the model's settings, by the `id` the catalog gives each:

```ts
await nest.dispatch({
  message,
  model: {
    provider: "codex",
    model: "gpt-6.1-sol",
    options: { effort: "high", serviceTier: "flex", verbosity: "low" },
  },
});
```

| Setting       | Type      | What it sets                                                                                                                                             |
| ------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `effort`      | `string`  | How much it reasons: `low`, `medium`, `high`, or what the model has                                                                                      |
| `fastMode`    | `boolean` | Faster answers from the same model, where its provider sells them                                                                                        |
| `serviceTier` | `string`  | The provider's service tier, as it names it (`flex`, `priority`)                                                                                         |
| `thinking`    | `boolean` | Whether the model thinks before it answers, where that is on or off                                                                                      |
| `mode`        | `string`  | The session's mode (`plan`). For a run on any model, give the dispatch's own `mode` ([runs-and-threads.md](runs-and-threads.md#what-a-session-is-given)) |

Any other is the provider's own, by its id. The catalog lists each model's as `ModelSetting`s (`options` on a model), so a client can show them without knowing a provider:

```ts
type ModelSetting = {
  id: string; // "effort", "mode", "fastMode", "serviceTier", "thinking", or the provider's own
  label: string;
  kind?: "select" | "boolean"; // `select` when left out: one of `values`
  role?: "reasoning" | "mode" | "speed" | "other"; // what it is for
  values: Array<{ id: string; label: string; description?: string }>; // none for a `boolean`
  default?: string | boolean;
};
```

- One the catalog lists is checked at dispatch: a value it does not take (or not `true` or `false` for a `boolean`) is `InvalidDispatch` (`invalid_model_options`). One it does not list is passed on, and a provider that has no such setting says so with a `session.updated` `notice`, and runs the turn at its default.
- One left out is the model's own default.
- An ACP agent's session config options become these, by the names every agent shares: its effort option (`thought_level`, `effort` or `reasoning_effort`) is `effort`, its mode option `mode`, a service tier `serviceTier`, a switch for speed `fastMode`, and `thinking`; any other keeps its own id. Pi's `effort` is its `--thinking` level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- An agent with fast mode and no service tier (Codex's adapter) takes `serviceTier` as fast mode: `fast` or `priority` turns it on, `default` or `standard` off.

What a run actually ran on is in `run.status().settings` (`{ model?, modelName?, effort?, effortName? }`, from its last attempt's `session.updated`): the values the agent names the model and effort by, and the names it shows for them, such as `Opus 5.5` and `Medium`. The ACP providers fill all four; Pi says only the effort it was given.

## Usage tracking

Providers emit `usage` events during a turn with tokens, context size, cost, and rate-limit status. When a run succeeds, `settled.usage` (and `run.status().usage`) contains the summed token counts and cost across all turns.

`run.status().usageByModel` has what each model of the run used (`[{ provider, model, usage }]`), a failed attempt's too, in whatever state the run is.

`nest.usage.totals` sums them over the runs in the store:

```ts
const week = await nest.usage.totals({ by: "model", since: "7 days" });
week.total; // { runs, inputTokens, outputTokens, ..., totalTokens, cost?, partialCost }
week.rows; // the same for each key, the most tokens first: [{ provider: "claude", model: "claude-opus-5-5", ... }]
```

- `by` is `model` (the default), `provider`, `preset`, `project`, `thread` or `day` (on the clock of `timeZone`, by default this machine's).
- `since` is a time or a length of time (`"7 days"`), `until` a time; `project`, `preset`, `thread` and `rootRun` (a run and all it led to) narrow it.
- `cost` is what the providers told, in US dollars. `partialCost` says that some usage is in no cost, because its provider told none. Say what a model costs, in dollars for a million tokens, and Nest works it out, for the runs before too, and in place of what the provider tells:

```ts
const sol = { provider: "codex", model: "gpt-6.1-sol" };
await nest.usage.setPrice(sol, { input: 5, output: 25, cachedRead: 0.5 });
await nest.usage.prices(); // [{ provider: "codex", model: "gpt-6.1-sol", input: 5, ... }]
await nest.usage.clearPrice(sol);
```

A plan's windows (each one's share used and reset time) are read outside a run with `nest.usage.limits()`, for every provider, or `nest.planUsage(provider)`: see [Plan usage](providers.md#plan-usage). `nest usage` and `nest limits` print both.

## Keeping a settings page current

`nest.changes()` is a feed of what changed of the things such a page shows: `{ kind }`, one of `models`, `favorites`, `providers` (the catalog changes with them), `cooldowns`, `prices`, `catalog`, `limits` and `auth` (a sign-in went on). It says what to read again, not what it is now:

```ts
for await (const { kind } of nest.changes({ signal })) {
  if (kind === "cooldowns") show(await nest.cooldowns.list());
}
```

What is in the store is seen whichever process changed it, within half a second; the catalog, the limits and the sign-ins are this process's own. Over HTTP it is `GET /changes`.
