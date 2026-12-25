# Models and failover

Models are written as `<harness>/<model>`, where `<harness>` is one of Nest's harnesses (the built-in `claude`, `codex`, `antigravity` and `pi`, and those in `harnesses`). Omit `/<model>` (e.g. `"claude"` or `"pi"`) to use that harness's default model. `nest catalog` lists each harness's models by the ids a ref takes.

## The model a dispatch runs on

A dispatch may name one model, with its options:

```ts
await nest.dispatch({ message, model: "claude/claude-opus-5-5", options: { effort: "high" } });
```

or a failover list, each entry with its own effort (`models: ["claude/claude-opus-5-5", { model: "codex", effort: "low" }]`), or the name of a [saved list](#saved-lists) (`models: "router"`), or nothing. The first of these that says something is the run's list:

1. the dispatch's (`model` with `options`, or `models`; `nest run --model ... --effort ...`);
2. the agent's (`defineAgent({ models })`);
3. Nest's (`createNest({ models })`, `defineConfig({ models })`);
4. the saved list `default` (`nest.models`, or its first alone through `nest.defaultModel` and `nest model set`), with the dispatch's effort in place of the saved one if it gave one;
5. else the default model of the first harness the catalog finds available, in Nest's order (yours, then `claude`, `codex`, `antigravity`, `pi`), with the dispatch's effort if it gave one.

A dispatch that gives `options` and no model has its effort before those of whichever list it runs on. A model of the list that does not take it is passed over while another is left.

`model` and `models` together are refused; so are `options` beside `models`. Each named model is checked against the catalog when the run is dispatched:

- a harness Nest does not have fails with `InvalidDispatch` (`unknown_harness`), listing Nest's harnesses;
- where the catalog lists the harness's models, a model it does not list fails (`unknown_model`, with its models), and an effort the model does not take fails (`invalid_model_options`, with its efforts). A model may be named by its id, its label, one of its `aliases` (Claude Code's own `opus`, for the Opus it runs now), or words that pick out one model (`claude/opus-5.5`); the run records the catalog's id. Another version is never taken for the one named;
- where the catalog lists none (a harness without `discover`, or one that is not available now), the model is passed to the harness as given;
- with no model named and no harness available, the dispatch fails (`no_harness`), saying why each harness is not.

## The saved default

A choice of model that outlives the process, for a settings screen or a person at a shell:

```ts
await nest.defaultModel.set("claude/claude-opus-5-5", { effort: "medium" });
await nest.defaultModel.get(); // { model: "claude/claude-opus-5-5", options: { effort: "medium" } }, or undefined
await nest.defaultModel.clear();
```

```sh
nest model set claude/claude-opus-5-5 --effort medium
nest model get
nest model clear
```

- `set` checks the model as a dispatch's is, and fails the same way (`unknown_harness`, `unknown_model`, `invalid_model_options`). It returns what it saved, by the catalog's id.
- The store keeps it, one for the whole store: in `sqlite(file)` every process on the file has the same one, and in `memory()` it is gone when Nest closes. The CLI's is in the project's `.nest/nest.db`.
- A run takes its model when it is dispatched: a change applies to the next dispatch, and to a schedule's next firing.
- A project or an agent that names models goes before it.

## Saved lists

Lists of models kept in the store by names of your own, for a settings screen that says which models route, review or write titles:

```ts
await nest.models.set("router", [
  { model: "claude/claude-haiku-5-5", effort: "low" },
  { model: "codex", effort: "low" },
]);
await nest.dispatch({ message, models: "router" });

await nest.models.get("router"); // the list, by the catalog's ids, or undefined
await nest.models.list(); // { router: [...], default: [...] }
await nest.models.remove("router");
```

```sh
nest models set router claude/claude-haiku-5-5@low codex@low
nest models list
nest models clear router
```

- Whatever takes `models` takes a name: a dispatch, `defineAgent`, `createNest`, a schedule, `POST /dispatch`. The list is read when a run is dispatched, so a change applies to the next one.
- A name no one has saved says nothing: the next level is asked (the agent's, Nest's, `default`, the first available harness). So an agent may name a list before anyone has chosen its models.
- `set` checks every model as a dispatch's is. One whose harness or model goes later is passed over while another of the list is left; with none left, the dispatch fails as it would have for the first.
- The dispatch's `options` go before the list's own efforts.
- `default` is the list of a dispatch that names no model. `nest.defaultModel` is its first model, and `defaultModel.set` makes the list of that model alone.
- `nest.models.setFavorites(["claude/claude-opus-5-5"])` and `favorites()` keep the models a person marked, for a picker to put first. Nest itself does nothing with them.

## Failover

Nest tries models in order. Failover triggers on these `HarnessError` kinds:

| Kind          | Meaning                                                         |
| ------------- | --------------------------------------------------------------- |
| `usage_limit` | Out of quota or rate-limited                                    |
| `auth`        | Not signed in or expired credentials                            |
| `provider`    | Provider, agent process, or unknown model failure               |
| `timeout`     | Turn exceeded `turnTimeout` (default 30 minutes per prompt)     |
| `idle`        | The harness said nothing for `idleTimeout` (default 10 minutes) |

- `cancelled` stops the run immediately without failing over.
- `idle`: every event a harness sends (a message delta, a tool call, usage, a mode change) starts the idle time again; time waiting for an approval (`permissions: "ask"`) or inside one of Nest's tools (the agent's, a toolkit's, `submit_result`) does not count. The dispatch's `idleTimeout` wins over the agent's, which wins over Nest's.
- A model whose harness the worker does not have (it was removed since the dispatch, or the dispatch came from a client with other harnesses) is skipped, as an attempt of kind `unknown_harness` ([harnesses.md](harnesses.md#changing-harnesses-while-nest-runs)).
- A model whose harness cannot hold the agent's access is skipped under `enforce: "strict"` (an attempt of kind `access`); a dispatch that no model of its list can hold is refused at once ([agents.md](agents.md#what-holds-it)).
- When a fallback model takes over, it is told the thread so far, with what the failed model had already said and done in this turn, and goes on from there. A fallback on a harness that has a session on the thread goes on in that session, and is told only what it missed ([Changing models on a thread](runs-and-threads.md#changing-models-on-a-thread)).
- If every model fails, the run settles as `failed` with `reason: "models_exhausted"` (`ModelsExhausted` in `@anyrange/nest/effect`) and per-model `attempts`.

### Leaving a plan early

Nest uses a model until its limit. When to leave one before that is your app's to say: read what is left, and give the dispatch its `models` in that order.

```ts
const plans = await nest.usage.limits(); // from a short-lived cache
const isNearlyUsed = (model: string) =>
  plans.some(
    ({ harness, usage }) =>
      harness === model.split("/")[0] &&
      usage.available &&
      usage.windows.some(({ usedPercent }) => usedPercent >= 90),
  );

const models = ["claude/claude-opus-5-5", "codex/gpt-6.1-sol"];
await nest.dispatch({
  message: "Hello",
  // The nearly used ones last, not out: they are still better than a run that fails.
  models: models.toSorted((a, b) => Number(isNearlyUsed(a)) - Number(isNearlyUsed(b))),
});
```

## Rate-limit cooldowns and pausing

When a model fails with `usage_limit`:

1. A limit of the whole account (`five_hour`, `seven_day`, `monthly`) rests every model of its harness, and one of a model's own week (`seven_day_opus`) that model alone. Which it was is the harness's word (`HarnessError.window`, or the turn's `usage.limit.window`), else what its [plan usage](harnesses.md#plan-usage) says at that moment; not known, it is the model alone.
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
// [{ ref: "claude", harness: "claude", scope: "account", until: "2026-12-24T18:00:00.000Z", window: "five_hour" }]
await nest.cooldowns.clear("claude"); // every model of the harness; "claude/opus": that one; nothing: all
```

`clear` has the runs that were paused for those models go on at once. A harness that is signed in or out through `nest.auth` starts with none. `nest limits` prints them, and `nest limits --clear claude` ends them.

### Auto-resume

A run goes on by itself once its limit resets, for resets within `maxPause`. What an app needs for a setting of its own, and a banner on a thread:

```ts
// The person's setting, read at each dispatch. A weekly limit takes days to reset.
const run = await nest.dispatch({ thread, message, maxPause: autoResume ? 7 * 86_400_000 : 0 });

const { state, pausedUntil } = await run.status(); // "paused": say when it goes on
await run.cancel(); // do not go on
await nest.cooldowns.clear("claude"); // go on now
```

With `maxPause: 0`, or a reset further away than it allows, the run fails with `models_exhausted`, and its `attempts` say `until` when each model is passed over: the reset, or `cooldownMillis` from then where the harness gave none. To go on later all the same, for one a person asks for after the fact, schedule the thread's next message:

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
| `idleTimeout`    | `600000` (10m)  | Max time a turn may go without a harness event; `0` never. Also on an agent and a dispatch.                               |
| `cooldownMillis` | `300000` (5m)   | Fallback cooldown when a harness reports no `resetsAt`                                                                    |
| `maxPause`       | `21600000` (6h) | Max total wait time for rate-limit resets (`0` disables pause). Also on a dispatch.                                       |

## What a harness can run

`discover` on a harness, and the catalog over all of them, list each harness's models without a model turn: their IDs (what a ref takes after `harness/`), labels, efforts with their defaults where the harness says, and the model a bare `harness` ref runs. Claude Code and Codex are asked through their own CLIs, Pi through its RPC, any other ACP agent through `session/options`. See [harnesses.md](harnesses.md#discovery-and-the-catalog).

## Reasoning effort

Give a dispatch's one model `options: { effort }`, or use `{ model, effort }` objects in any `models` list, to request a reasoning level:

```ts
defineAgent({
  name: "review",
  instructions: "...",
  models: [{ model: "claude/claude-opus-5-5", effort: "high" }, "codex/gpt-6.1-sol"],
});
```

- **ACP**: sets the session's `thought_level` / `effort` / `reasoning_effort` config option.
- **Pi**: passes `--thinking <level>` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- An effort the catalog says the model does not take is refused at dispatch. Where the catalog cannot say, and the model turns out not to take it, the turn runs at the default and emits a `session.updated` event with a `notice`.
- A model list has no string form for an effort: `claude/claude-opus-5-5:high` names a model called `claude-opus-5-5:high`. A list read from a string (an environment variable) is parsed into `{ model, effort }` by the caller.

What a run actually ran on is in `run.status().settings` (`{ model?, modelName?, effort?, effortName? }`, from its last attempt's `session.updated`): the values the agent names the model and effort by, and the names it shows for them, such as `Opus 5.5` and `Medium`. The ACP harnesses fill all four; Pi says only the effort it was given.

## Model settings

A dispatch's one model takes its settings in `options` (`Models.Options`), beside `model`:

```ts
await nest.dispatch({
  message,
  model: "codex/gpt-6.1-sol",
  options: { effort: "high", serviceTier: "flex", extra: { verbosity: "low" } },
});
```

| Option        | Type                                          | What it sets                                                                                                                             |
| ------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `effort`      | `string`                                      | The reasoning effort ([above](#reasoning-effort))                                                                                        |
| `mode`        | `string`                                      | The session's mode (`plan`): the dispatch's `mode` by a longer name ([runs-and-threads.md](runs-and-threads.md#what-a-session-is-given)) |
| `fastMode`    | `boolean`                                     | Faster answers from the same model, where its harness sells them                                                                         |
| `serviceTier` | `string`                                      | The provider's service tier, as it names it (`flex`, `priority`)                                                                         |
| `thinking`    | `boolean`                                     | Whether the model thinks before it answers, where that is on or off                                                                      |
| `extra`       | `Record<string, string \| boolean \| number>` | Any other setting, by the `id` the catalog gives it                                                                                      |

The catalog lists each model's settings as `ModelSetting`s (`options` on a model), so a client can
show them without knowing a harness:

```ts
type ModelSetting = {
  id: string; // "effort", "mode", "fastMode", "serviceTier", "thinking", or the harness's own
  label: string;
  kind?: "select" | "boolean"; // `select` when left out: one of `values`
  role?: "reasoning" | "mode" | "speed" | "other"; // what it is for
  values: Array<{ id: string; label: string; description?: string }>; // none for a `boolean`
  default?: string | boolean;
};
```

- An ACP agent's session config options become these, by the names every agent shares: its effort
  option is `effort`, its mode option `mode`, a service tier `serviceTier`, a switch for speed
  `fastMode`, and `thinking`; any other keeps its own id. Pi lists its thinking levels as `effort`.
- A setting the catalog lists is checked at dispatch: a value it does not take (or not `true` or
  `false` for a `boolean`) is `InvalidDispatch` (`invalid_model_options`). One it does not list is
  passed on, and a harness that has no such setting says so with a `session.updated` `notice`.
- An agent with fast mode and no service tier (Codex's adapter) takes `serviceTier` as fast mode:
  `fast` or `priority` turns it on, `default` or `standard` off.
- A list of models has no `options`: each entry has its `effort` alone.

## Usage tracking

Harnesses emit `usage` events during a turn with tokens, context size, cost, and rate-limit status. When a run succeeds, `settled.usage` (and `run.status().usage`) contains the summed token counts and cost across all turns.

`run.status().usageByModel` has what each model of the run used, a failed attempt's too, in whatever state the run is.

`nest.usage.totals` sums them over the runs in the store:

```ts
const week = await nest.usage.totals({ by: "model", since: "7 days" });
week.total; // { runs, inputTokens, outputTokens, ..., totalTokens, cost?, partialCost }
week.rows; // the same for each key, the most tokens first: [{ key: "claude/claude-opus-5-5", ... }]
```

- `by` is `model` (the default), `harness`, `agent`, `project`, `thread` or `day` (on the clock of `timeZone`, by default this machine's).
- `since` is a time or a length of time (`"7 days"`), `until` a time; `project`, `agent`, `thread` and `rootRun` (a run and all it led to) narrow it.
- `cost` is what the harnesses told, in US dollars. `partialCost` says that some usage is in no cost, because its harness told none. Say what a model costs, in dollars for a million tokens, and Nest works it out, for the runs before too, and in place of what the harness tells:

```ts
await nest.usage.setPrice("codex/gpt-6.1-sol", { input: 5, output: 25, cachedRead: 0.5 });
await nest.usage.prices();
await nest.usage.clearPrice("codex/gpt-6.1-sol");
```

A plan's windows (each one's share used and reset time) are read outside a run with `nest.usage.limits()`, for every harness, or `nest.planUsage(harness)`: see [Plan usage](harnesses.md#plan-usage). `nest usage` and `nest limits` print both.

## Keeping a settings page current

`nest.changes()` is a feed of what changed of the things such a page shows: `{ kind }`, one of `models`, `favorites`, `providers` (the catalog changes with them), `cooldowns`, `prices`, `catalog`, `limits` and `auth` (a sign-in went on). It says what to read again, not what it is now:

```ts
for await (const { kind } of nest.changes({ signal })) {
  if (kind === "cooldowns") show(await nest.cooldowns.list());
}
```

What is in the store is seen whichever process changed it, within half a second; the catalog, the limits and the sign-ins are this process's own. Over HTTP it is `GET /changes`.
