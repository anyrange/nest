# Models and failover

Models are written as `<harness>/<model>`, where `<harness>` is one of Nest's harnesses (the built-in `claude`, `codex` and `pi`, and those in `harnesses`). Omit `/<model>` (e.g. `"claude"` or `"pi"`) to use that harness's default model. `nest catalog` lists each harness's models by the ids a ref takes.

## The model a dispatch runs on

A dispatch may name one model, with its options:

```ts
await nest.dispatch({ message, model: "claude/opus", options: { effort: "high" } });
```

or a failover list, each entry with its own effort (`models: ["claude/opus", { model: "codex", effort: "low" }]`), or nothing. The first of these that says something is the run's list:

1. the dispatch's (`model` with `options`, or `models`; `nest run --model ... --effort ...`);
2. the agent's (`defineAgent({ models })`);
3. Nest's (`createNest({ models })`, `defineConfig({ models })`);
4. else the default model of the first harness the catalog finds available, in Nest's order (yours, then `claude`, `codex`, `pi`), with the dispatch's effort if it gave one.

`model` and `models` together are refused; so are `options` beside `models`. Each named model is checked against the catalog when the run is dispatched:

- a harness Nest does not have fails with `InvalidDispatch` (`unknown_harness`), listing Nest's harnesses;
- where the catalog lists the harness's models, a model it does not list fails (`unknown_model`, with its models), and an effort the model does not take fails (`invalid_model_options`, with its efforts). A model may be named by its id, its label, or words that pick out one model (`claude/sonnet` for `claude/claude-sonnet-5`); the run records the catalog's id;
- where the catalog lists none (a harness without `discover`, or one that is not available now), the model is passed to the harness as given;
- with no model named and no harness available, the dispatch fails (`no_harness`), saying why each harness is not.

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
- If every model fails, the run settles as `failed` with `reason: "models_exhausted"` (`ModelsExhausted` in `nest/effect`) and per-model `attempts`.

## Rate-limit cooldowns and pausing

When a model fails with `usage_limit`:

1. It cools down until `resetsAt` (from `HarnessError.resetsAt` or the turn's `usage.limit.resetsAt`, capped at 7 days), or for `cooldownMillis` (default 5 minutes) if no reset time is reported.
2. Subsequent runs skip cooling models.
3. If **all** models in a run's list are cooling, the run pauses instead of failing:
   - Emits `run.paused` (`{ reason: "usage_limit", until }`), and both the run and thread report status `paused`.
   - At the earliest reset time, emits `run.resumed` and retries the model list.
   - `maxPause` caps total pause time per run (default 6 hours; set `0` to disable pausing). If the earliest reset exceeds the remaining `maxPause`, the run fails with `models_exhausted`.
   - A paused run holds no process: the store has its resume, which whichever process is the worker at `until` works.
   - Which models are cooling is kept in the store (`model_cooldowns`): a new worker, or another process's, skips them too.

### Timing options on `createNest` / `Nest.layer`

| Option           | Default         | Description                                                                                           |
| ---------------- | --------------- | ----------------------------------------------------------------------------------------------------- |
| `turnTimeout`    | `1800000` (30m) | Max time per prompt (ms in `nest`, `Duration.Input` in `nest/effect`). Also overridable per dispatch. |
| `idleTimeout`    | `600000` (10m)  | Max time a turn may go without a harness event; `0` never. Also on an agent and a dispatch.           |
| `cooldownMillis` | `300000` (5m)   | Fallback cooldown when a harness reports no `resetsAt`                                                |
| `maxPause`       | `21600000` (6h) | Max total wait time for rate-limit resets (`0` disables pause)                                        |

## What a harness can run

`discover` on a harness, and the catalog over all of them, list each harness's models without a model turn: their IDs (what a ref takes after `harness/`), labels, efforts with their defaults where the harness says, and the model a bare `harness` ref runs. Claude Code and Codex are asked through their own CLIs, Pi through its RPC, any other ACP agent through `session/options`. See [harnesses.md](harnesses.md#discovery-and-the-catalog).

## Reasoning effort

Give a dispatch's one model `options: { effort }`, or use `{ model, effort }` objects in any `models` list, to request a reasoning level:

```ts
defineAgent({
  name: "review",
  instructions: "...",
  models: [{ model: "claude/opus", effort: "high" }, "codex/gpt-6.1-sol"],
});
```

- **ACP**: sets the session's `thought_level` / `effort` / `reasoning_effort` config option.
- **Pi**: passes `--thinking <level>` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- An effort the catalog says the model does not take is refused at dispatch. Where the catalog cannot say, and the model turns out not to take it, the turn runs at the default and emits a `session.updated` event with a `notice`.
- A model list has no string form for an effort: `claude/opus:high` names a model called `opus:high`. A list read from a string (an environment variable) is parsed into `{ model, effort }` by the caller.

What a run actually ran on is in `run.status().settings` (`{ model?, modelName?, effort?, effortName? }`, from its last attempt's `session.updated`): the values the agent names the model and effort by, and the names it shows for them, such as `Opus 5.5` and `Medium`. The ACP harnesses fill all four; Pi says only the effort it was given.

## Usage tracking

Harnesses emit `usage` events during a turn with tokens, context size, cost, and rate-limit status. When a run succeeds, `settled.usage` (and `run.status().usage`) contains the summed token counts and cost across all turns.

A plan's windows (each one's share used and reset time) are read outside a run with `nest.planUsage(harness)`: see [Plan usage](harnesses.md#plan-usage).
