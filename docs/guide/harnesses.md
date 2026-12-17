# Harnesses

Harnesses run the underlying coding-agent process (Claude Code, Codex, Pi, or any ACP-compatible agent). Models reference them by name, as `<harness>/<model>`.

`@anyrange/nest` and `@anyrange/nest/effect` have three built in, by these names: `claude` (`claude()`), `codex` (`codex()`) and `pi` (`pi()`). `createNest()` needs none listed. `harnesses` only changes that: it adds one, replaces a built-in by its name, or turns one off with `false`:

```ts
import { createNest } from "@anyrange/nest";
import { acp, claude } from "@anyrange/nest/acp";

const nest = await createNest({
  harnesses: {
    claude: claude({ env: { CLAUDE_CONFIG_DIR: "/srv/claude" } }), // replaces the built-in
    codex: false, // turned off
    opencode: acp({
      command: "npx",
      args: ["-y", "opencode-ai@1.19.6", "acp"],
      label: "OpenCode",
    }),
  },
});
```

The order is yours first, then the built-ins you did not name (`claude`, `codex`, `pi`); a dispatch that names no model, with none saved as the default, takes the default model of the first one available in that order ([models.md](models.md#the-model-a-dispatch-runs-on)). `@anyrange/nest/core` and `@anyrange/nest/core/effect` have no built-in: there `harnesses` is the whole list.

Each harness is built once, the first time something needs it (a run on it, a dispatch that checks its access, the catalog), and shared by all of them. A built-in's code is not loaded until then: a Nest that runs on Claude Code never loads Pi's, and one not installed costs a lookup on `PATH` when the catalog asks.

Harnesses start lazily on the first session and stop when Nest closes, or once they were replaced or removed and nothing uses them. Child processes inherit Nest's environment with Nest's own MCP credentials (`NEST_TOKEN`, `NEST_MCP_TOKEN`, `NEST_MCP_URL`, `NEST_MCP_HEADERS`) stripped.

## Changing harnesses while Nest runs

`nest.harnesses` adds, replaces and removes harnesses on a running Nest (on the `Nest` service in `@anyrange/nest/effect` too), so a product whose operator edits providers registers each one as a harness, by the provider's id:

```ts
await nest.harnesses.set("claude-work", claude({ env: { CLAUDE_CONFIG_DIR: "/srv/work" } }));
await nest.harnesses.set("claude-work", claude({ env: { CLAUDE_CONFIG_DIR: "/srv/other" } })); // replaced
await nest.harnesses.remove("claude-work");
await nest.harnesses.names(); // ["claude", "codex", "pi"]
```

- **Names and order** follow the rules of `harnesses` above. A new one comes after yours and before the built-ins you did not name; a replacement of one of yours keeps its place; a built-in you replace becomes one of yours. `remove` turns a built-in off as `false` does. A bad name, or a value that is not a harness, is `InvalidOptions`; removing a name Nest does not have is `UnknownHarness`.
- **Every `set` is a replacement**, even with the same definition, which can be built again: call it only when something changed.
- **What is in progress finishes where it started.** A run holds the harnesses of its whole model list from its start (or from when it is taken up again after a pause, a wait or a restart) until it ends, so a failover in the middle stays among them, whatever is replaced or removed meanwhile. A run taken after the change is on the new one, on the same thread too, in a new session that is told [the whole thread](runs-and-threads.md#changing-models-on-a-thread).
- **A session belongs to the harness that opened it.** One that takes over a name (a replacement, or a `set` after a `remove`) never resumes the sessions of the one before: another command or account may not have them. After a restart Nest cannot tell whether a name still means the same harness: it asks the one it was given to resume, and where that has no such session the thread starts a new one, told the whole thread.
- **The old one stops when its last user lets go**: the last run on it, catalog question or plan-usage reading. A thread's idle session does not keep it: it is closed. `set` and `remove` wait for it to stop when nothing uses it, and otherwise return at once.
- **A run that names a harness that is gone** (it was queued, paused, waiting for its children, or left by a worker that stopped) skips that model with an `attempt.skipped` of kind `unknown_harness` and tries the next; with none left it fails as `models_exhausted` (`ModelsExhausted`), each attempt saying why. A paused run finds out at its reset. A new dispatch that names one is refused at once (`InvalidDispatch`, `unknown_harness`), one whose list comes from its agent or from Nest's `models` too: those lists do not change with the harnesses. A schedule's is tried again, as the harness may be back.
- **A sign-in under way** on the one that went is stopped ([signing in](#signing-in-and-out)).
- **The catalog and `planUsage`** are the new harness's from then on: a replaced one is discovered again when it is next asked for, the others' answers are kept, and a removed one is no longer listed.
- **Cooldowns stay**: they are the store's, by model ref (`claude-work/opus`), so a replacement under the same name is skipped until the limit the old one hit resets.

Give the harnesses you know of to `createNest` rather than set them after: the worker takes the runs that wait in the store as soon as it starts, and one whose harness is not there yet skips it.

Harnesses are values of one process and are not in the store: a change is this process's alone, and gone when it exits. The runs run on the worker's. See [a client's harnesses](runs-and-threads.md#a-clients-harnesses).

## Capabilities

Nest reads what a harness can do from its capabilities, never from its name. A harness's own are known before any session opens; a session's once it is open (an ACP agent says in its `initialize` answer).

The catalog lists each harness's (`nest.catalog()`, `GET /catalog`, `list_harnesses`). `resume`, `steer` and `attachments` are what its sessions do; where only an open session can say, the catalog leaves them out. `test/catalog.test.ts` checks this grid against the built harnesses.

| Capability         | `claude()` | `codex()` | `acp()`       | `pi()` |
| ------------------ | ---------- | --------- | ------------- | ------ |
| `structuredOutput` | no         | no        | no            | no     |
| `nativeSkills`     | no         | no        | no            | yes    |
| `inProcessTools`   | no         | no        | no            | no     |
| `subagents`        | yes        | no        | no            | no     |
| `resume`           | yes        | yes       | its handshake | yes    |
| `steer`            | yes        | yes       | its handshake | yes    |
| `attachments`      | yes        | yes       | yes           | no     |

`scripted()` (`@anyrange/nest/testing`) calls the tool set in process (`inProcessTools`), and takes each of the others as an option: `structuredOutput` and `nativeSkills` default to no, `subagents`, `resume`, `steer` and `attachments` to yes.

- **`structuredOutput`**: the harness takes the result's JSON Schema (`SessionOptions.output`) and returns the result itself; otherwise Nest adds `submit_result`.
- **`nativeSkills`**: the harness gives the agent its skill folders itself; otherwise Nest lists them in the instructions.
- **`inProcessTools`**: the harness calls the session's tool set directly; otherwise it serves them over MCP with `mountMcp` (below).
- **`subagents`**: the harness carries out an agent's `subagents`: it can allow subagents of its own with no more than the agent has, and reports what each does ([agents.md](agents.md#subagents)). Codex has subagents, but none Nest controls.
- **`resume`**: a later session goes on with this one by its ID. A generic ACP agent can when it answers `initialize` with `session/resume` or `session/load`.
- **`steer`**: `run.steer` can add to the turn in progress (Claude Code and Codex through `_session/steering`; a generic ACP agent when its `initialize` advertises it) ([runs-and-threads.md](runs-and-threads.md#steering)); without it a steer is queued as the next message.
- **`attachments`**: the session takes attachments in its own form (an ACP agent as `resource_link`s); without it Nest lists them in the prompt's text ([runs-and-threads.md](runs-and-threads.md#attachments)).

## Built-in harnesses

### ACP (`@anyrange/nest/acp`)

Runs any agent speaking the [Agent Client Protocol](https://agentclientprotocol.com) over stdio (one shared process per harness, and for Claude Code a second one for sessions with subagents; each is restarted if it dies, and both stop with the harness).

| Helper             | Adapter / Auth                                                                 | Notes                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude(options?)` | `@agentclientprotocol/claude-agent-acp` using local `claude` login             | Sets `CLAUDE_CODE_EXECUTABLE` if needed. Sets session mode `default` so Claude prompts before edits/commands. Below `access: "full"`, opens sessions with the level's tools, its shell in Claude Code's sandbox, and no settings file ([agents.md](agents.md#what-holds-it)). |
| `codex(options?)`  | `@agentclientprotocol/codex-acp` using `~/.codex/auth.json` or `CODEX_API_KEY` | Sets `CODEX_PATH` to the machine's `codex` if there is one. Sets the session mode by access: `read-only`, `workspace-write` or `agent-full-access` ([agents.md](agents.md#what-holds-it)).                                                                                    |
| `acp(options)`     | Any ACP stdio command                                                          | Generic ACP harness                                                                                                                                                                                                                                                           |

`AcpOptions`:

| Option    | Type                     | Description                                                                                         |
| --------- | ------------------------ | --------------------------------------------------------------------------------------------------- |
| `command` | `string`                 | Executable to spawn (required for `acp()`)                                                          |
| `args`    | `string[]`               | Command arguments                                                                                   |
| `env`     | `Record<string, string>` | Additional environment variables                                                                    |
| `label`   | `string`                 | Display label for logs/errors                                                                       |
| `mode`    | `string`                 | ACP session mode applied to every session (if supported by agent); `codex()` sets its own by access |

Behavior details:

- **Models**: The suffix after `<harness>/` matches against the adapter's model option value, name, or words of them. `claude()` lists the ids models run as (`claude-opus-5-5`), with Claude Code's short names (`opus`) as `aliases`, and its adapter finds the one for an id. Unknown models fail with the available list.
- **Tools**: Served with `mountMcp` and connected over HTTP MCP when supported, otherwise via a stdio MCP bridge.
- **Steering**: ACP has no way to add to a turn in progress. An agent whose `initialize` answer has `_meta.steering.supported: true` (the Claude adapter from 0.115.0 and the Codex adapter from 2.13.0 do) takes `_session/steering`, which Nest sends with `idleBehavior: "promptRequired"`: `injected` is accepted; `promptRequired` (no turn running) or an error is declined, and Nest queues the text; no answer, because the agent's process ended, is `uncertain`.
- **Attachments**: Sent as `resource_link` content blocks, which every ACP agent takes: a path as a `file:` URI (from the session's directory when relative), a URL as it is, with `name` and `mimeType`.
- **Sessions**: Resumed across turns and processes via `session/resume` (fallback `session/load`).
- **Mode**: The session mode (`mode`, or the one `claude()` and `codex()` set by access) is what makes permission requests reach Nest, so it is part of holding the access. An agent that lacks the mode, or reports another one (`current_mode_update`) as it sets it, fails the open under `enforce: "strict"` (`HarnessError`, `access_not_held`; failover tries the next model); under `best` the session opens and its first turn says so with a `session.updated` `notice`.
- **Effort**: Set via the session's `thought_level` / `effort` / `reasoning_effort` config option. Unsupported effort levels emit a `session.updated` `notice` and fall back to the agent default.
- **What it runs on**: The first turn emits `session.updated` with the model option's value and display name and the effort option's current value and display name (`{ model: "opus", modelName: "Opus 5.5", effort: "medium", effortName: "Medium" }`), whether asked for or the agent's default; again whenever a `config_option_update` changes them. No `effort` means the model has no effort setting.
- **Debug logging**: `NEST_DEBUG=acp` logs JSON-RPC traffic to stderr.

### Pi (`@anyrange/nest/pi`)

Runs [Pi](https://pi.dev) in RPC mode (`pi --mode rpc`), spawning one process per session using your local `pi` login.

`PiOptions`:

| Option    | Type                     | Default | Description                          |
| --------- | ------------------------ | ------- | ------------------------------------ |
| `command` | `string`                 | `"pi"`  | Executable path                      |
| `args`    | `string[]`               | `[]`    | Arguments placed before Nest's flags |
| `env`     | `Record<string, string>` | —       | Additional environment variables     |
| `label`   | `string`                 | `"Pi"`  | Display label                        |

Behavior details:

- **Models**: Use Pi's `provider/id` format (e.g. `pi/openrouter/anthropic/claude-haiku-4.5`), or `pi` for Pi's default. Run `pi --list-models` to list available IDs.
- **Access**: below `full`, Pi runs with its level's tools (`--no-tools` at `none`, `--tools read,grep,find,ls` at `read`, with `edit,write` at `workspace`, each with `mcp__nest__*` when Nest serves tools) and `--no-extensions --no-context-files --no-approve`, and `--no-mcp` when Nest serves no tools (when it does, the `--tools` allowlist leaves out every other MCP server's tools). Pi has no sandbox, so it does not hold `workspace` ([agents.md](agents.md#what-holds-it)). Extension `confirm` dialogs route to `permit`; other dialogs are cancelled.
- **Skills**: Passed natively via `--skill <path>`.
- **Tools**: Served with `mountMcp`, and registered by the extension Nest loads (`--extension`) from `NEST_MCP_URL` and `NEST_MCP_HEADERS`, which Nest sets for that process alone.
- **Steering**: Pi's RPC `steer` command, read after the turn's current tool calls and before its next model call. A steer Pi answers after the run has settled is taken back out of Pi's queue (`clear_queue`) and declined, so it is queued as the thread's next message instead. A steer Pi never answers is `uncertain`.
- **Attachments**: Not taken: Pi's RPC takes images only as base64 bytes, not references. Nest lists them in the prompt's text.
- **Effort**: Passed via `--thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- **Sessions**: Persisted via Pi's session file and resumed with `--session`.
- **Debug logging**: `NEST_DEBUG=pi` logs RPC records to stderr.

## Session events

A run's events are the harness's `SessionEvent` items plus Nest's own. Item IDs stay stable from `started` to `completed`.

| Event                                      | Key fields                                                                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `turn.started`                             | `turn`, `session`, `model?`                                                                                                                                       |
| `session.updated`                          | `model?`, `modelName?`, `mode?`, `effort?`, `effortName?`, `notice?`; one with `model` is the whole model and effort setting                                      |
| `message.started`, `reasoning.started`     | `item`, `agent?`                                                                                                                                                  |
| `message.delta`, `reasoning.delta`         | `item`, `agent?`, `text` (live only; never stored)                                                                                                                |
| `message.completed`, `reasoning.completed` | `item`, `agent?`, `text`                                                                                                                                          |
| `tool.started`                             | `item`, `agent?`, `title`, `kind`, `tool?`, `input?`                                                                                                              |
| `tool.updated`                             | `item`, `agent?`, `title?`, `kind?`, `input?`                                                                                                                     |
| `tool.completed`                           | `item`, `agent?`, `title`, `kind`, `status` (`completed` \| `failed`), `output?`                                                                                  |
| `subagent.updated`                         | `agent`, `launch?`, `title?`, `description?`, `prompt?`, `state?` (`running` \| `idle`), `stopReason?` (`end_turn`, `error`, `cancelled`), `error?`               |
| `permission.requested`                     | `request` (`PermissionRequest`)                                                                                                                                   |
| `permission.resolved`                      | `request` (ID), `decision`                                                                                                                                        |
| `permission.cancelled`                     | `request` (ID)                                                                                                                                                    |
| `usage`                                    | `inputTokens?`, `outputTokens?`, `cachedReadTokens?`, `cachedWriteTokens?`, `reasoningTokens?`, `totalTokens?`, `contextUsed?`, `contextSize?`, `cost?`, `limit?` |
| `turn.completed`                           | `turn`, `reply` (`{ text, output? }`)                                                                                                                             |

An event with an `agent` is a subagent's, by the ID its harness gave it; without one it is the session's own agent's ([agents.md](agents.md#subagents)). `subagent.updated` says the rest of it, each one replacing the fields it has: `title` and `state: "running"` when it starts, `launch` (the tool call that launched it) and `prompt`, then `state: "idle"` with its `stopReason` and, where it failed, `error`. Claude Code does not show the launching call itself as a tool call, unless it was refused. A subagent's messages are never the reply. One still running when its turn or run ends, however it ends, is stored as `idle` and `cancelled` just before.

Tool `input` and `output` are truncated to 8,000 characters of JSON if larger. Nest adds `attempt.started`, `context.handoff` (what the session was told of the thread it missed: [Changing models on a thread](runs-and-threads.md#changing-models-on-a-thread)), `attempt.failed`, `turn.steered` (`turn`, `text`: a steer the turn in progress took), `request.opened`, `request.resolved`, `request.cancelled`, `result.rejected`, `problem.reported`, `run.paused`, and `run.resumed` around turns. The store keeps a tool's updates folded into its `tool.completed` and a turn's last `usage`; `message.started`, `reasoning.started`, the deltas and `tool.updated` are live only ([runs-and-threads.md](runs-and-threads.md#events)).

## Plan usage

`nest.planUsage(harness)` reads the usage of the plan a harness is signed in with, by the harness's name, without a model turn: what T3 Code's usage page and Claude Code's `/usage` show.

```ts
const usage = await nest.planUsage("claude");

if (usage.available) {
  for (const window of usage.windows) {
    console.log(window.label ?? window.id, `${100 - window.usedPercent}% left`, window.resetsAt);
  }
}
```

```ts
type PlanUsage =
  | {
      available: true;
      checkedAt: string; // ISO 8601
      plan?: string; // "pro", "max", "team", "enterprise"
      windows: Array<{
        id: string; // "five_hour", "seven_day", or "seven_day_<model>" ("seven_day_fable")
        label?: string; // the provider's name for a model's window: "Fable"
        usedPercent: number; // 0 to 100
        resetsAt?: string; // ISO 8601
      }>;
      extraUsage?: {
        enabled: boolean;
        usedPercent?: number;
        used?: { amount: number; currency: string }; // in dollars, not cents
        limit?: { amount: number; currency: string };
      };
    }
  | {
      available: false;
      checkedAt: string;
      reason: "unsupported" | "no_plan" | "failed";
      message: string;
    };
```

- It never rejects for a harness that cannot tell: `unsupported` is a harness without plan usage (every one but `claude()` and `codex()` today) or a Claude Code or Codex too old to say; `no_plan` is a login without plan limits (an API key, Bedrock, Vertex); `failed` is one that did not start or answer in time (30 seconds). Only a name Nest does not have rejects (`UnknownHarness`).
- **Claude Code**: Nest starts the machine's `claude` (the one the preset runs: `CLAUDE_CODE_EXECUTABLE`, the `PATH`, or `~/.local/bin`) in a temporary directory with no tools, no settings file (so no hooks, plugins or allow rules), no MCP server and no saved session, sends it the `initialize` and `get_usage` control requests of the stream-JSON protocol the Claude Agent SDK speaks, and stops it, in a second or two. No prompt is sent, so no model runs and nothing is billed. Claude Code answers from its own sign-in; Nest never reads a credential, and keeps nothing else it says (not the account its `initialize` names, nor its stderr). `get_usage` is experimental in Claude Code, so its shape may change: what Nest cannot read is `failed`.
- Each call asks again; cache it if many callers read it, and drop what you kept for a harness you `set`.
- **Codex**: Nest starts the machine's `codex` (from the `PATH`) as `codex app-server` in a temporary directory, sends the app-server's JSON-RPC `initialize` and `account/rateLimits/read`, and stops it. No thread is started, so no model runs. It reads the main allowance's windows (`five_hour`, `seven_day`, or `monthly` by their length; Free and Go have a monthly one) and the plan (`free`, `plus`, `pro`), and keeps nothing else Codex says. A Codex signed in with an API key has no plan limits (`no_plan`).
- During a turn, `usage` events still carry `limit` (the window the session is closest to); `planUsage` is every window at once.

A custom harness tells its own by giving its `Harness` a `planUsage` Effect (`Harness.PlanUsage` in `@anyrange/nest/effect`); `scripted(script, { planUsage })` in `@anyrange/nest/testing` answers a fixed one.

## Discovery and the catalog

A built harness's `discover` (`Harness.build(definition)` in `@anyrange/nest/effect`) says what it is without a model turn, and never fails: whether it is installed and its version, whether it is signed in (`signed_in`, `signed_out` or `unknown`), why it cannot run (`unavailable`: `not_installed`, `signed_out` or `failed`, with a message), its models, the model a ref without one runs (`defaultModel`), and how the models were read (`source`). Each model is `{ id, label, description?, options }`, where `id` is what a model ref takes after `harness/` and `options` its settings, each with its values and, where the harness says before a session, its default. `effort`, the one Nest sets, is the only one listed today.

| Harness    | Version, sign-in                                                                           | Models                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude()` | Claude Code's `initialize` control request (the account), else `claude auth status --json` | The same `initialize`: every model with its effort levels; no default effort (Claude Code says none before a turn). Default model `default`.                                              |
| `codex()`  | `codex --version`; the app-server's `account/read`                                         | The app-server's `model/list` (hidden ones left out), with each model's efforts and default; `config/read` for the model your config pins (listed first, and the default) and its effort. |
| `pi()`     | `pi --version`; signed in when Pi lists a model                                            | `get_available_models` from `pi --mode rpc --no-session --offline`: only providers with credentials, as `provider/id`, with their thinking levels.                                        |
| `acp()`    | `initialize`'s `agentInfo`; `auth/status` where the agent has it                           | `session/options` where the agent has it (no session is opened); else a session opened in the system's temporary directory and closed. The effort option is the current model's only.     |

`claude()` and `codex()` ask the machine's `claude` and `codex`, which their adapters run; with none, or with a `command` of your own, they ask the adapter as `acp()` does. Each start is a process with nothing it would load or keep, in the system's temporary directory; none runs a model.

The catalog gathers this for every harness Nest has, with its capabilities and its access table (whether, and by what, it holds each access: [agents.md](agents.md#what-holds-it)), keeps each answer for `maxAge` (default 5 minutes), and asks again on `refresh`. A harness that does not answer within `timeout` (default 30 seconds) is listed `failed`; one whose program is not on `PATH` is `not_installed`, with what to install or set. A harness without `discover` is listed as installed, `auth: "unknown"`, with no models: its models are whatever its agent takes, and Nest passes any model to it as given. `scripted(script, { discovery })` in `@anyrange/nest/testing` says a fixed one.

It is on every surface:

| Where                   | How                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `@anyrange/nest`        | `await nest.catalog({ refresh? })`: `CatalogEntry[]`                                |
| `@anyrange/nest/effect` | `nest.catalog({ refresh? })` on the `Nest` service                                  |
| HTTP                    | `GET /catalog?refresh=1` ([http.md](../integrations/http.md))                       |
| MCP                     | the `list_harnesses` tool ([mcp.md](../integrations/mcp.md))                        |
| CLI                     | `nest catalog [--refresh] [--json]` ([cli.md](../integrations/cli.md#nest-catalog)) |

A dispatch checks its models against it: a harness Nest lacks, or a model the catalog lists its harness's models without, fails at dispatch with what there is; where the catalog lists no models for a harness, the model is passed through.

## Signing in and out

`nest.auth` signs a harness in and out from your product, also when the person's browser is on another machine than Nest. The harness's own program does it and keeps the credentials: Nest passes a pasted code or a key on once, and never stores, logs or reports one. Whether a harness _is_ signed in is the catalog's `auth`; `nest.auth` has where a sign-in is.

```ts
await nest.auth.signIn("claude"); // returns at once, as `starting`
for await (const state of nest.auth.watch("claude")) {
  show(state); // state.interaction says what the person is to do
  if (["succeeded", "failed", "cancelled"].includes(state.phase)) break;
}

// From the form the interaction was shown in:
await nest.auth.respond("claude", {
  flow: state.flow,
  interaction: state.interaction.id,
  response: { type: "code", code: pasted },
});
```

| Method                                   | What it does                                                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `state(harness)`                         | The state now: `phase`, `methods` (none where Nest cannot sign it in), `canSignOut`, and the sign-in's own |
| `watch(harness, { signal? })`            | The state now, then each new one, until the harness is removed                                             |
| `signIn(harness, { method?, browser? })` | Starts one, by the first method unless you name one. Asked again while it is under way, it is the same one |
| `respond(harness, answer)`               | Answers the interaction. One it does not take is `AuthError` `invalid_response`, and can be given again    |
| `cancel(harness, { flow? })`             | Stops it, and the harness's program, and waits until it has                                                |
| `signOut(harness)`                       | Signs out, for every program on the machine that shares the sign-in                                        |

`state.interaction`, while the phase is `waiting`, is one of:

| `type`        | Show                                                      | Answer (`response`)                                                                                                                                                                  |
| ------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser`     | A link to `url`                                           | With `acceptsCode`, the code the page ends with: `{ type: "code", code }`. With `requiresConsent`, leave to open it: `{ type: "browser", action: "accept" \| "decline" }`. Else none |
| `deviceCode`  | A link to `url`, and `userCode` to type there             | None                                                                                                                                                                                 |
| `credentials` | An input for each of `fields` (`{ name, label, secret }`) | `{ type: "credentials", values: { [name]: value } }`                                                                                                                                 |

What each harness offers:

| Harness    | Methods                                                   | With `browser: "remote"` (default)     | With `browser: "local"`       |
| ---------- | --------------------------------------------------------- | -------------------------------------- | ----------------------------- |
| `claude()` | `claudeai`, `console`, `sso` (`claude auth login`)        | A page that ends with a code to paste  | A page alone (not on Windows) |
| `codex()`  | `chatgpt`, `apiKey` (the app-server's `account/login`)    | `chatgpt`: a device code               | `chatgpt`: a page alone       |
| `acp()`    | Those its `initialize` lists that need no terminal        | The page it asks to open, with consent | The same                      |
| `pi()`     | None: sign in with `pi` on the machine, or a key in `env` |                                        |                               |

- **`browser: "local"`** is for a browser on the machine Nest runs on: the page answers to a port of `localhost`, so there is nothing to paste.
- **A device code** must be allowed in ChatGPT's security settings; where it is not, the sign-in fails and says so.
- **`claude()` and `codex()` with a `command` of their own** are signed in as `acp()` is, by what that command offers.
- **When a sign-in has ended**, however it did, and after a sign-out, the harness is started anew for the next run, the catalog asks it again, and idle sessions close. A run in progress finishes as it was signed in; threads go on with their sessions.
- **One at a time for each harness**; another is `AuthError` `in_progress`. One not finished in 10 minutes fails. `harnesses.set` and `remove` stop the replaced harness's, and closing Nest stops them all.
- **`AuthError`** has a `reason` (`unsupported`, `not_installed`, `unknown_method`, `in_progress`, `not_waiting`, `invalid_response`, `failed`) and a message fit for the person. A sign-in that fails once started is not thrown: its state is `failed`, with the `message`.
- **This process's alone**, as `nest.harnesses` is: call it in the process the runs run in. A sign-in under way ends with it.

Two harnesses whose programs share one sign-in (two `claude()` with the same `CLAUDE_CONFIG_DIR`) are signed in and out together, but only the one you named is started anew: `set` the other again, or `catalog({ refresh: true })`. A cooldown from the account before stays until its limit resets.

**Who may call it.** The state has the page and the code of a sign-in under way, and whoever finishes it chooses the account your runs are billed to. Nest's own HTTP routes, MCP server and CLI have none of this: give it [routes of your own](../integrations/http.md#signing-harnesses-in), behind your own check of who is asking. `@anyrange/nest/schemas` has `AuthState` and `AuthAnswer` to read them with, in a browser too.

## Writing a custom harness

Use `Harness.define(build)` from `@anyrange/nest/effect` to create a custom harness value usable in both `@anyrange/nest` and `@anyrange/nest/effect`:

```ts
interface Harness {
  readonly label: string;
  readonly capabilities: {
    readonly structuredOutput: boolean;
    readonly nativeSkills: boolean;
    readonly inProcessTools: boolean;
    /** It carries out `SessionOptions.subagents`. */
    readonly subagents?: boolean;
    // What its sessions do, where it knows before one opens; each session still says.
    readonly resume?: boolean;
    readonly steer?: boolean;
    readonly attachments?: boolean;
  };
  readonly open: (options: SessionOptions) => Effect<Session, HarnessError, Scope>;
  readonly planUsage?: Effect<PlanUsage>; // never fails: `available: false` says why
  /** Whether, and by what, it holds each access; without it, as far as it asks (`prompts`). */
  readonly access?: (access: Access) => {
    held: boolean;
    by: "sandbox" | "tools" | "prompts" | "none";
    note?: string;
  };
  /** What it is without a model turn; never fails (`unavailable` says why). */
  readonly discover?: Effect<Discovery>;
  /** How it is signed in and out (`nest.auth`); without it, outside Nest. */
  readonly auth?: {
    readonly describe: Effect<{ methods: ReadonlyArray<Method>; canSignOut: boolean }, AuthError>;
    readonly signIn: (method: string, flow: Flow) => Effect<void, AuthError, Scope>;
    readonly signOut: Effect<void, AuthError>;
  };
}

interface Session {
  readonly id: string;
  readonly resumed: boolean;
  readonly model: string | undefined;
  readonly capabilities: {
    readonly resume: boolean;
    readonly steer: boolean;
    readonly attachments: boolean;
  };
  readonly prompt: (input: Input) => Stream<SessionEvent, HarnessError>;
  /**
   * Only with `capabilities.steer`. Never fails: `declined` when no turn can take it (it was not
   * delivered), `uncertain` when it was sent and no answer came.
   */
  readonly steer?: (input: Input) => Effect<"accepted" | "declined" | "uncertain">;
  readonly cancel: Effect<void>;
  readonly close: Effect<void>;
}

interface Input {
  readonly text: string;
  /** Empty unless the session has `capabilities.attachments`: Nest puts them in `text` otherwise. */
  readonly attachments: ReadonlyArray<Attachment>; // { path | url, mediaType?, name? }
}

interface SessionOptions {
  readonly cwd: string;
  readonly model: string | undefined;
  readonly instructions: string;
  /** The session's tools: `list` (MCP descriptors) and `call(name, input)`, which never fails. */
  readonly tools: ToolSet;
  /** Serves `tools` over MCP for the session's scope; `undefined` when there are none. */
  readonly mountMcp: Effect<McpEndpoint | undefined, never, Scope>;
  readonly output: Record<string, unknown> | undefined;
  readonly resume: string | undefined;
  /** Opened under `enforce: "best"` even where `access` says it is not held: do the nearest. */
  readonly access: {
    readonly level: "none" | "read" | "workspace" | "full";
    readonly permissions: "auto" | "ask";
    readonly network: boolean;
  };
  /** Given, its agent may launch subagents, which call no more of `tools` than these. */
  readonly subagents?: false | { readonly tools: ReadonlyArray<string> };
  readonly effort: string | undefined;
  readonly skills: ReadonlyArray<{ name: string; description: string; path: string }>;
  readonly permit: (request: PermissionRequest) => Effect<Decision>;
}
```

A harness whose agent runs in another process runs `mountMcp` in `open` and gives the agent the endpoint: a loopback address and a bearer token of the session's own, served until the session's scope closes. A harness whose agent runs in Nest's process declares `inProcessTools`, calls `tools.call` directly, and never runs `mountMcp`, so no server is opened for it. A harness declares a session capability only where it does the thing natively: Nest makes up for the rest (a steer becomes the next message, attachments become lines of text).

Helpers in `Harness` (`@anyrange/nest/effect`):

- `Harness.define(build)`: wraps a scoped build Effect into an opaque harness definition.
- `Harness.turn({ session, model }, (turn) => ...)`: creates the `SessionEvent` stream; `turn` provides `emit`, `text("message" | "reasoning", chunk)`, `endText`, `lastMessage`, `ask(permit, request)`, and `release`.
- `Harness.runTurn(stream, onEvent?)`: drains a turn stream to its `Reply`.
- `Harness.classifyFailure(message)`: classifies an error message into a `HarnessError` kind (`usage_limit`, `auth`, `provider`, `cancelled`, `timeout`).
- `Harness.Attachment` (the schema), `Harness.attachmentName(attachment)` (its name, or the last part of its path or URL) and `Harness.attachmentLines(attachments)` (the text Nest adds for a session without `attachments`).

### Permission types

```ts
type PermissionRequest = {
  id: string;
  toolCall?: string;
  kind: string; // read, edit, execute, search, fetch, think, other, ...
  title: string;
  tool?: string;
  input?: unknown;
  allowAlways: boolean;
};

type Decision = {
  outcome: "allow_once" | "allow_always" | "reject";
  reason?: string;
};
```
