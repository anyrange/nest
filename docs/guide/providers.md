# Providers

Providers run the underlying coding-agent process (Claude Code, Codex, Antigravity, Pi, or any ACP-compatible agent). A provider is one of these with an account and settings, under a name of yours, and a model is chosen by that name: `{ provider: "claude", model: "claude-opus-5-6" }` ([models.md](models.md)).

`@anyrange/nest` and `@anyrange/nest/effect` have four built in, by these names: `claude` (`claude()`), `codex` (`codex()`), `antigravity` (`antigravity()`) and `pi` (`pi()`). `createNest()` needs none listed. `providers` only changes that: it adds one, replaces a built-in by its name, or turns one off with `false`:

```ts
import { createNest } from "@anyrange/nest";
import { acp, claude } from "@anyrange/nest/acp";

const nest = await createNest({
  providers: {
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

The order is yours first, then the built-ins you did not name (`claude`, `codex`, `antigravity`, `pi`); a dispatch that names no model, with none saved as the default, takes the default model of the first one available in that order ([models.md](models.md#the-model-a-dispatch-runs-on)). `@anyrange/nest/core` and `@anyrange/nest/core/effect` have no built-in: there `providers` is the whole list.

Each provider is built once, the first time something needs it (a run on it, a dispatch that checks its access, the catalog), and shared by all of them. A built-in's code is not loaded until then: a Nest that runs on Claude Code never loads Pi's, and one not installed costs a lookup on `PATH` when the catalog asks.

Providers start lazily on the first session and stop when Nest closes, or once they were replaced or removed and nothing uses them. Child processes inherit Nest's environment with Nest's own MCP credentials (`NEST_TOKEN`, `NEST_MCP_TOKEN`, `NEST_MCP_URL`, `NEST_MCP_HEADERS`, `NEST_EXTRA_MCP_SERVERS`) stripped.

A thread's session stays open between its runs, its process with it, so the next message goes on at once. `sessionIdleTimeout`, `maxLiveSessions` and `openTimeout` bound how long one stays, how many do, and how long one may take to open ([sessions between runs](runs-and-threads.md#sessions-between-runs)).

#### Work an agent leaves running

Claude Code can end its turn with a command still running in the background (a build, a deploy, `gh pr
checks --watch`), or a `Monitor`. Its session is then kept past `sessionIdleTimeout`, for 12 hours at
most, and is the last to go under `maxLiveSessions`. When the command ends, Claude Code goes on by itself, and
that turn is a run of the thread, with origin `{ kind: "background", ownerRun }`: its events, its cost
and its answer are the thread's like any other's, and it asks for approvals as the run before it did.
It has that run's models, access and tools, and is in its tree. If a message comes first, the turn is
part of that message's run.

- The work is a process of the session's: it ends with it, when Nest stops for one. A
  [follow](follows.md) or a [job](jobs.md) holds over that.
- An agent with a typed `result`, or with [subagents](presets.md#subagents) of its own, has none: Nest does
  not take up the turn of the first, and the second's commands stay in the foreground.
- In a provider of your own, `Session.background` tells Nest of it.

## Several accounts

Two providers of one kind may run side by side, each with its own sign-in, settings and sessions: give each its own home and a `label` to tell them apart in messages.

```ts
const nest = await createNest({
  providers: {
    "claude-work": claude({ homeDir: "~/.claude-work", label: "Claude Code (work)" }),
    "codex-ci": codex({ homeDir: "/srv/codex-ci", env: { CODEX_API_KEY: key } }),
    "pi-team": pi({ agentDir: "/srv/pi-team", label: "Pi (team)" }),
  },
});
```

| Provider        | Home option | What it sets                                                                |
| --------------- | ----------- | --------------------------------------------------------------------------- |
| `claude()`      | `homeDir`   | `CLAUDE_CONFIG_DIR`, instead of `~/.claude`                                 |
| `codex()`       | `homeDir`   | `CODEX_HOME`, instead of `~/.codex`; made if it is not there                |
| `antigravity()` | `homeDir`   | Its profile, instead of `~/.nest/antigravity` ([Antigravity](#antigravity)) |
| `pi()`          | `agentDir`  | `PI_CODING_AGENT_DIR`, instead of `~/.pi/agent`                             |
| `acp()`         | —           | Its own `env`, as the agent reads it                                        |

`~` is the machine's user's home, and a relative path is from Nest's directory. `discover`, `auth` and `planUsage` run in the same home, so the catalog, a sign-in and the plan's usage are of that account.

### One Codex home, two accounts

With `accountHomeDir`, two accounts of Codex share one home, and so their sessions, config and skills: a thread's files are there whichever account runs.

```ts
codex({ homeDir: "~/.codex", accountHomeDir: "~/.codex-accounts/work", label: "Codex (work)" });
```

The account's home keeps its `auth.json`, its list of models and its temporary files. Everything else there is a link into `homeDir`, made before Codex starts, and Codex opens the shared home's databases (`CODEX_SQLITE_HOME`, unless you set it). Give a folder that is new or empty: one that is the shared home, is within it, or has files or links of its own is refused and left as it was. What Codex itself writes there in place of a link later is the account's from then on.

### Launch arguments

`launchArgs` of `claude()` and `codex()` are for the program itself, where `args` is its adapter's:

```ts
claude({ launchArgs: ["--chrome", "--plugin-dir", "/srv/plugin"] });
codex({ launchArgs: ["-c", "model_provider=azure"] });
```

Each session of Claude Code is started with them, and `codex app-server` whenever Nest or its adapter starts it (not on Windows, where the adapter has no way to be given them). A flag that a run decides (its model, its session, its access) or that Nest talks to the program by is refused, such as `--model`, `--resume`, `--permission-mode`, `--settings` and `--output-format`. They are the host's own word: a plugin or a `-c` setting loaded so is at work below `full` access too. They are no place for a secret, as every process on the machine can read them: give a key in `env`.

## Providers a person sets up

`nest.providers` is the providers as someone sets them up on a settings page: more accounts of one, another ACP agent, a program at another path, one switched off. The store keeps them, so they are there the next time (with `sqlite(file)`), and in every process on the store by its next dispatch or run. Each is a provider by its name, as those of the `providers` option are.

```ts
import { createNest, secret } from "@anyrange/nest";

nest.providers.kinds(); // what may be added, with the settings each takes: claude, codex, antigravity, pi, acp
await nest.providers.add("claude-work", { kind: "claude", label: "Work", home: "~/.claude-work" });
await nest.providers.add("opencode", { kind: "acp", command: "opencode", args: ["acp"] });
await nest.providers.update("claude-work", {
  env: { REGION: "eu", API_TOKEN: secret(value) },
  hiddenModels: ["claude-haiku-5-5"],
  customModels: [{ id: "claude-next", label: "Next" }],
});
await nest.providers.disable("codex");
await nest.providers.reorder(["claude-work", "claude"]);
await nest.providers.check("claude-work"); // its catalog entry, asked now
await nest.dispatch({ message: "Hello", model: { provider: "claude-work", model: "default" } });
```

| Setting        | What it is                                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `label`        | What it is called, in the catalog and the limits                                                                                                                             |
| `color`        | An accent to tell it by, `#rrggbb`                                                                                                                                           |
| `command`      | The program: Claude Code or Codex itself, which its adapter then runs; `agy`; Pi; the ACP agent. A name on the `PATH`, or a path (`~` is home)                               |
| `args`         | Its arguments ([launch arguments](#launch-arguments)), for all but `antigravity`                                                                                             |
| `home`         | A home of its own ([several accounts](#several-accounts)), for all but `acp`                                                                                                 |
| `accountHome`  | Codex: a home for this account's sign-in alone, with all else shared with `home` ([one home, two accounts](#one-codex-home-two-accounts))                                    |
| `signInMethod` | Antigravity: `google`, `gemini-api-key` or `agent-platform`, the last two on a key in `env` ([Antigravity](#antigravity)). Without it, by the key it is given, else `google` |
| `env`          | Variables it runs with, by name: a value, or a [secret](#secrets)                                                                                                            |
| `hiddenModels` | Models a picker leaves out: `hidden: true` in the catalog, and not among those an agent may choose for its children. One named outright still runs                           |
| `customModels` | Models it runs and does not list: `custom: true` in the catalog, and a dispatch may name them                                                                                |
| `modelOrder`   | Its models first to last, by its own names for them, in the catalog and on the page. Those left out come after, as the provider lists them                                   |

`update` changes what it is given, by name within `env`, and `null` takes a setting away. A run in progress finishes as it started, and the next one has the change; at the same `home` it goes on in the thread's session.

A built-in provider is set up the same way (`update("claude", { command })`), and `remove("claude")` takes that away again. One your code gave (`providers`, `nest.harnesses.set`) stays as your code gave it: of its settings a person changes the label, the color, the models shown and their order, its place and whether it is on. `list()` says which is which (`source`), which settings of how it runs each takes (`fields`), and why one cannot be made (`problem`).

A failure is a `NestError` (`ProviderError` in `@anyrange/nest/effect`) with a `reason` (`not_found`, `unknown_kind`, `taken`, `bad_name`, `invalid`, `no_secrets`, `secret_failed`, `install_failed`) and a message for the person. Over HTTP these are routes only where the server says so ([`manage`](../integrations/http.md#providers-and-sign-ins)); in a terminal, [`nest provider`](../integrations/cli.md#nest-provider).

A `command` is a program Nest starts, with the variables given: let only those set providers up who may run any program on the machine.

A kind of your own is an option, by the name `add` takes: `make` gives the provider of a command, arguments, a home and variables.

```ts
const nest = await createNest({
  providerKinds: {
    opencode: {
      label: "OpenCode",
      fields: ["env"],
      form: [{ field: "env", label: "Variables", description: "OpenCode reads its keys here." }],
      make: ({ env }) => acp({ command: "opencode", args: ["acp"], env }),
    },
  },
});
```

`kinds()` has a `form` for each kind: the `label`, `description` and `placeholder` of each setting as that kind uses it (`CODEX_HOME path`, `~/.codex`), and the `options` of its `signInMethod`. A kind of your own gives its own, and a `check` that says what is wrong with settings before they are kept.

### Installing and updating

`nest.providers.install(id)` puts a provider's program on this machine where it is not there, and otherwise brings it to its newest version. Claude Code, Codex, Antigravity and Pi are installed as their makers say to, and updated by what installed them, which their path tells: their own `update`, Homebrew, npm, pnpm or bun. One installed in another way is left alone, and the error says so; one that fails says what to run yourself. It may take minutes, and one runs at a time.

`nest.providers.registry()` lists the agents there are to add: those of the [official registry](https://github.com/agentclientprotocol/registry) of agents that speak ACP, such as OpenCode, Cursor and Copilot, without the ones Nest has built in. `addFromRegistry(agent)` adds one, as a provider like any other:

```ts
const agents = await nest.providers.registry(); // [{ id, name, version, description, icon, by }]
const added = await nest.providers.addFromRegistry("opencode"); // id: "opencode"
await nest.providers.install(added.id); // later: at the registry's newest version
```

`by` is what it runs by: `npx`, `uvx`, or a `download`, which is checked against the registry's sum where it has one (some agents have none there) and kept in `$NEST_HOME/agents` (`~/.nest/agents`); without it, there is no build for this machine. A program that is downloaded is removed with the last provider that runs it. Nest reads the newest versions only when a page or a person asks, and at most once an hour.

`providerRegistry` is another registry (`{ list, resolve, remove? }`, or `acpRegistry({ read, dir })` of `@anyrange/nest/acp` for a mirror of the official one), or `false` for none. A kind of your own is installed by its `program` (`{ latest, install, manual? }`).

### A settings page

`nest.providers.page()` is what a screen for all of this shows, in one read: each provider with how it is (`status`, `message`), its account, the newer version of its program where there is one (`update`), what a person can run to install or update it themselves (`installCommand`), its models, its [sign-in](#signing-in-and-out) and its settings, beside the [saved lists of models](models.md#saved-lists) and the favourites. `nest.providers.save(change)` takes any change such a screen makes, as plain data (`{ type: "update", id, changes }`, `{ type: "lineup", name, models }`, `{ type: "sign-in", id }`), and returns the page as it then is. One that takes long to say how it is does not hold the page up: it is `checking` meanwhile, and `changes` tells when it answered. `takes` lists the settings every provider has beside its `fields`, and `checkedAt` is when all of them were last asked what they are. So a host passes on one read and one write:

```tsx
// The server: GET answers with `await nest.providers.page()`, POST with `await nest.providers.save(change)`.
// The client, with `npx shadcn add anyrange/nest/providers-settings`:
<ProvidersSettings
  {...page}
  onChange={async (change) => setPage(await post("/providers", change))}
/>
```

`ProvidersPage` and `ProvidersPageChange` of `@anyrange/nest/schemas` decode both. [`nest.changes()`](models.md#keeping-a-settings-page-current) says when to read the page again: a sign-in goes on (`auth`), say, or the catalog was read (`catalog`). The page has whose accounts they are and the address of a sign-in under way, so show it only to who may set the providers up. Nest's own routes have it at `/providers-page`, with `manage`.

### Secrets

Nest's store never has a secret. It has a reference, and your app keeps the value, in the system's keychain or a secret manager:

```ts
const nest = await createNest({
  secrets: {
    get: (reference) => keychain.read(reference), // "nest/claude-work/API_TOKEN"
    set: (reference, value) => keychain.write(reference, value),
    remove: (reference) => keychain.delete(reference),
  },
});
await nest.providers.update("claude-work", { env: { API_TOKEN: secret(value) } });
// kept as { secret: "nest/claude-work/API_TOKEN", changedAt }
```

`{ secret: "env:NAME" }` is a variable of Nest's own process, and needs no `secrets`. Any other reference goes to `get` as it is, so one that is in your secret manager already can be named (`{ secret: "op://vault/item" }`). A secret is read when the provider is made: at start, after it was given again, and on `check`. A provider whose secret cannot be read does not run, and says so (`problem`). A variable given as a plain string is kept in the store as it is, and shown.

## Changing providers while Nest runs

`nest.harnesses` adds, replaces and removes providers on a running Nest (on the `Nest` service in `@anyrange/nest/effect` too), for a product that makes them in code. One whose users set them up has [`nest.providers`](#providers-a-person-sets-up).

```ts
await nest.harnesses.set("claude-work", claude({ env: { CLAUDE_CONFIG_DIR: "/srv/work" } }));
await nest.harnesses.set("claude-work", claude({ env: { CLAUDE_CONFIG_DIR: "/srv/other" } })); // replaced
await nest.harnesses.remove("claude-work");
await nest.harnesses.names(); // ["claude", "codex", "antigravity", "pi"]
```

- **Names and order** follow the rules of `providers` above. A new one comes after yours and before the built-ins you did not name; a replacement of one of yours keeps its place; a built-in you replace becomes one of yours. `remove` turns a built-in off as `false` does. A bad name, or a value that is not a provider, is `InvalidOptions`; removing a name Nest does not have is `UnknownProvider`.
- **Every `set` is a replacement**, even with the same definition, which can be built again: call it only when something changed.
- **What is in progress finishes where it started.** A run holds the providers of its whole model list from its start (or from when it is taken up again after a pause, a wait or a restart) until it ends, so a failover in the middle stays among them, whatever is replaced or removed meanwhile. A run taken after the change is on the new one, on the same thread too, in a new session that is told [the whole thread](runs-and-threads.md#changing-models-on-a-thread).
- **A session belongs to the provider that opened it.** One that takes over a name (a replacement, or a `set` after a `remove`) never resumes the sessions of the one before: another command or account may not have them. After a restart Nest cannot tell whether a name still means the same provider: it asks the one it was given to resume, and where that has no such session the thread starts a new one, told the whole thread.
- **The old one stops when its last user lets go**: the last run on it, catalog question or plan-usage reading. A thread's idle session does not keep it: it is closed. `set` and `remove` wait for it to stop when nothing uses it, and otherwise return at once.
- **A run that names a provider that is gone** (it was queued, paused, waiting for its children, or left by a worker that stopped) skips that model with an `attempt.skipped` of kind `unknown_provider` and tries the next; with none left it fails as `models_exhausted` (`ModelsExhausted`), each attempt saying why. A paused run finds out at its reset. A new dispatch that names one is refused at once (`InvalidDispatch`, `unknown_provider`), one whose list comes from its preset, its thread's last run or Nest's own `model` too: those lists do not change with the providers. A schedule's is tried again, as the provider may be back.
- **A sign-in under way** on the one that went is stopped ([signing in](#signing-in-and-out)).
- **The catalog and `planUsage`** are the new provider's from then on: a replaced one is discovered again when it is next asked for, the others' answers are kept, and a removed one is no longer listed.
- **Cooldowns stay**: they are the store's, by provider and model, so a replacement under the same name is skipped until the limit the old one hit resets.

Give the providers you know of to `createNest` rather than set them after: the worker takes the runs that wait in the store as soon as it starts, and one whose provider is not there yet skips it.

Providers given in code are values of one process and are not in the store: a change is this process's alone, and gone when it exits. What is to outlive it, or to be the same in each process, is a [provider](#providers-a-person-sets-up). The runs run on the worker's. See [a client's providers](runs-and-threads.md#a-clients-providers).

## Capabilities

Nest reads what a provider can do from its capabilities, never from its name. A provider's own are known before any session opens; a session's once it is open (an ACP agent says in its `initialize` answer).

The catalog lists each provider's (`nest.catalog()`, `GET /catalog`, `list_providers`). `resume`, `steer` and `attachments` are what its sessions do; where only an open session can say, the catalog leaves them out.

| Capability         | `claude()` | `codex()` | `antigravity()` | `acp()`       | `pi()` |
| ------------------ | ---------- | --------- | --------------- | ------------- | ------ |
| `structuredOutput` | no         | no        | no              | no            | no     |
| `nativeSkills`     | no         | no        | no              | no            | yes    |
| `inProcessTools`   | no         | no        | no              | no            | no     |
| `subagents`        | yes        | no        | no              | no            | no     |
| `resume`           | yes        | yes       | yes             | its handshake | yes    |
| `steer`            | yes        | yes       | its handshake   | its handshake | yes    |
| `attachments`      | yes        | yes       | yes             | yes           | yes    |

What else their sessions do, which a thread's operations and a dispatch's options need:

| Capability    | `claude()` | `codex()` | `antigravity()` | `acp()`       | `pi()` |
| ------------- | ---------- | --------- | --------------- | ------------- | ------ |
| `compaction`  | yes        | yes       | its handshake   | its handshake | yes    |
| `fork`        | yes        | yes       | yes             | its handshake | yes    |
| `modes`       | yes        | yes       | its handshake   | its handshake | no     |
| `questions`   | yes        | yes       | its handshake   | its handshake | yes    |
| `externalMcp` | yes        | yes       | yes             | yes           | yes    |

`scripted()` (`@anyrange/nest/testing`) calls the tool set in process (`inProcessTools`), and takes each of the first grid's others as an option: `structuredOutput` and `nativeSkills` default to no, `subagents`, `resume`, `steer` and `attachments` to yes. Of the second grid's, `questions` defaults to yes and the rest to no ([testing.md](../integrations/testing.md)).

- **`structuredOutput`**: the provider takes the result's JSON Schema (`SessionOptions.output`) and returns the result itself; otherwise Nest adds `submit_result`.
- **`nativeSkills`**: the provider gives the agent its skill folders itself; otherwise Nest lists them in the instructions.
- **`inProcessTools`**: the provider calls the session's tool set directly; otherwise it serves them over MCP with `mountMcp` (below).
- **`subagents`**: the provider carries out `subagents`: it can allow subagents of its own with no more than the agent has, and reports what each does ([presets.md](presets.md#subagents)). Codex has subagents, but none Nest controls.
- **`resume`**: a later session goes on with this one by its ID. A generic ACP agent can when it answers `initialize` with `session/resume` or `session/load`.
- **`steer`**: `run.steer` can add to the turn in progress (Claude Code and Codex through `_session/steering`; a generic ACP agent when its `initialize` advertises it) ([runs-and-threads.md](runs-and-threads.md#steering)); without it a steer is queued as the next message.
- **`attachments`**: the session takes attachments in its own form (an ACP agent as content blocks, Pi images as bytes); without it Nest lists them in the prompt's text ([runs-and-threads.md](runs-and-threads.md#attachments)).
- **`compaction`**: the session makes its context smaller when told to, between turns (`nest.threads.compact`); without it, that is `UnsupportedCapability` ([runs-and-threads.md](runs-and-threads.md#compacting-a-thread)).
- **`fork`**: the session can be copied, and a forked thread's first run goes on in the copy; without it the fork is told what was said ([runs-and-threads.md](runs-and-threads.md#forking-a-thread)).
- **`modes`**: the session takes a `mode` (`plan`), and changes it between turns. Without it a mode asked for is not set, and the run says so with a `session.updated` `notice`.
- **`questions`**: the agent can ask the person a question, which opens a request of kind `question` ([runs-and-threads.md](runs-and-threads.md#questions)). Only with `permissions: "ask"`: under `auto` nobody is there to answer, and the session is given no way to ask.
- **`externalMcp`**: the agent connects to the host's own MCP servers (`mcpServers`) beside Nest's ([tools.md](tools.md#mcp-servers-of-your-own)). A server the session cannot reach (an HTTP one where an ACP agent takes only stdio) is left out, with a `notice`.

## Built-in providers

### ACP (`@anyrange/nest/acp`)

Runs any agent speaking the [Agent Client Protocol](https://agentclientprotocol.com) over stdio (one shared process per provider, and for Claude Code a second one for sessions with subagents; each is restarted if it dies, and both stop with the provider).

| Helper                  | Adapter / Auth                                                                 | Notes                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude(options?)`      | `@agentclientprotocol/claude-agent-acp` using local `claude` login             | `@anyrange/nest` depends on the adapter, and runs that copy (or the project's) with Node. Sets `CLAUDE_CODE_EXECUTABLE` if needed. Sets session mode `default` so Claude prompts before edits/commands. Below `access: "full"`, opens sessions with the level's tools, its shell in Claude Code's sandbox, and no settings file ([presets.md](presets.md#what-holds-it)). |
| `codex(options?)`       | `@agentclientprotocol/codex-acp` using `~/.codex/auth.json` or `CODEX_API_KEY` | Runs the project's copy of the adapter, else fetches it with `npx` (from an empty directory of Nest's own, so a workspace's copy without its bin is not taken). Sets `CODEX_PATH` to the machine's `codex` if there is one. Sets the session mode by access: `read-only`, `workspace-write` or `agent-full-access` ([presets.md](presets.md#what-holds-it)).              |
| `antigravity(options?)` | `agy acp`, Google's own ACP server, with a Google sign-in or a key             | No adapter: Google's program as it is. In a profile of Nest's own ([below](#antigravity)). Sets session mode `default`, so it asks before it acts, and Nest answers by `access`.                                                                                                                                                                                          |
| `acp(options)`          | Any ACP stdio command                                                          | Generic ACP provider                                                                                                                                                                                                                                                                                                                                                      |

`AcpOptions`:

| Option    | Type                     | Description                                                                                         |
| --------- | ------------------------ | --------------------------------------------------------------------------------------------------- |
| `command` | `string`                 | Executable to spawn (required for `acp()`)                                                          |
| `args`    | `string[]`               | Command arguments                                                                                   |
| `env`     | `Record<string, string>` | Additional environment variables                                                                    |
| `label`   | `string`                 | Display label for logs/errors                                                                       |
| `mode`    | `string`                 | ACP session mode applied to every session (if supported by agent); `codex()` sets its own by access |

`claude()` also takes:

| Option             | Type      | Default | Description                                                                                                                                                                                                    |
| ------------------ | --------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `homeDir`          | `string`  | —       | Its `CLAUDE_CONFIG_DIR`: where it keeps its sign-in, settings and sessions ([several accounts](#several-accounts))                                                                                             |
| `builtinSubagents` | `boolean` | `false` | Below `full`, a run with `access: { subagents: true }` gets Claude Code's own kinds (Explore, Plan, ...) instead of the one Nest defines. Claude Code picks their tools, and they reach every tool Nest serves |

`codex()` also takes `homeDir`, its `CODEX_HOME`, and `accountHomeDir` ([one home, two accounts](#one-codex-home-two-accounts)); both take [`launchArgs`](#launch-arguments). `antigravity()` takes a `homeDir` for its profile, and a `signInMethod`.

#### Antigravity

`antigravity()` runs [Google's Antigravity CLI](https://antigravity.google), 1.5.1 or newer, by the ACP server it has itself (`agy acp`). Google signs it in and Google's program makes every call: Nest reads no token of it and asks Google for nothing.

- **Its own profile.** Its sign-in, settings and conversations are in `$NEST_HOME/antigravity` (`~/.nest/antigravity`), or in `homeDir`, and not in the `~/.gemini` of your terminal and IDE. So your own rules, skills and MCP servers of Antigravity are not there either: give an agent [skills](presets.md) and [`mcpServers`](tools.md#mcp-servers-of-your-own) in Nest.
- **Its own sign-in.** It starts signed out, even where you use `agy` already. [Signing in](#signing-in-and-out) opens Google's page, which ends with a code to paste back. Signing out removes the profile's sign-in alone, never your own `agy`'s.
- **Or a key.** With `GEMINI_API_KEY` (or `GOOGLE_API_KEY`, for Google Cloud's Agent Platform) in its `env`, it runs on that and needs no sign-in. One in Nest's own environment is not passed on, nor any other variable there that would choose an account or a project. `signInMethod` (`google`, `gemini-api-key`, `agent-platform`) says which, whatever keys it has: the others are then left out. Gemini Enterprise is not one of them.
- **Updates** come when you ask for them ([installing](#installing-and-updating)): it does not update itself while Nest runs it.
- It has no reading of its plan's usage in Nest.

Behavior details:

- **Models**: A selection's `model` is found among the adapter's model option by its value or name, else by words of them. `claude()` lists the ids models run as (`claude-opus-5-6`), with Claude Code's short names (`opus`) as `aliases`, and its adapter finds the one for an id. Unknown models fail with the available list.
- **Tools**: Served with `mountMcp` and connected over HTTP MCP when supported, otherwise via a stdio MCP bridge.
- **Steering**: ACP has no way to add to a turn in progress. An agent whose `initialize` answer has `_meta.steering.supported: true` (the Claude adapter from 0.115.0 and the Codex adapter from 2.13.0 do) takes `_session/steering`, which Nest sends with `idleBehavior: "promptRequired"`: `injected` is accepted; `promptRequired` (no turn running) or an error is declined, and Nest queues the text; no answer, because the agent's process ended, is `uncertain`.
- **Attachments**: A path or a URL is a `resource_link` content block, which every ACP agent takes: a path as a `file:` URI (from the session's directory when relative), a URL as it is, with `name` and `mimeType`. Bytes (inline `data`, or a stored `id`, which Nest reads) go as an `image` or `audio` block, or an embedded `resource`, where the agent's `promptCapabilities` take them; otherwise a text file's text goes in the message, and any other is named there.
- **Sessions**: Resumed across turns and processes via `session/resume` (fallback `session/load`).
- **Instructions**: Sent as the session's `systemPrompt` where the agent takes one, appended to its own; `instructionsMode: "replace"` overrides its own where the agent allows it.
- **Modes**: `mode` (`plan`) is the session's mode or its mode config option. A mode that would give more than `access` is refused: Claude Code takes `default`, `plan` and `dontAsk` at any level, `acceptEdits` only at `workspace` with `auto`, and any at `full` with `auto`. Codex's `plan` is a mode of its own, apart from the sandbox modes Nest sets by access.
- **Questions**: An agent's form (`elicitation/create`, `session/elicitation`; Claude Code's `AskUserQuestion`) is put to the caller as a request of kind `question`, with `permissions: "ask"`. Without it the agent is told it has nobody to ask.
- **Compaction and fork**: ACP has no request to compact: an agent that has a `/compact` command (both adapters) is sent one between turns, and says what came of it with `compaction_update`. `session/fork` copies a session.
- **Interrupting**: `run.interrupt()` sends `session/cancel` and keeps the session: the turn ends with what the agent had said.
- **MCP servers**: The host's `mcpServers` are passed with `session/new` beside Nest's. Every agent takes stdio; an `http` server only where `mcpCapabilities.http` says so.
- **Mode**: The session mode (`mode`, or the one `claude()` and `codex()` set by access) is what makes permission requests reach Nest, so it is part of holding the access. An agent that lacks the mode, or reports another one (`current_mode_update`) as it sets it, fails the open under `enforce: "strict"` (`HarnessError`, `access_not_held`; failover tries the next model); under `best` the session opens and its first turn says so with a `session.updated` `notice`.
- **Effort**: Set via the session's `thought_level` / `effort` / `reasoning_effort` config option. Unsupported effort levels emit a `session.updated` `notice` and fall back to the agent default.
- **Another model or effort**: A message on the thread's open session with another model or effort of the same provider sets them on that session (`session/set_config_option`) instead of opening it again; it reopens, resumed, when the provider's default model is asked after a named one, when the effort is left out after one was set, or when anything else it was opened with changed (access, tools, workspace).
- **Thinking**: `claude()` sets `CLAUDE_CODE_THINKING_DISPLAY=summarized` unless the machine's environment or `env` sets it: recent Claude models send their thinking empty otherwise, so no `reasoning` item comes. How much a model thinks is its effort's; Nest sets no thinking budget (`MAX_THINKING_TOKENS`), which would replace adaptive thinking with a fixed one.
- **What it runs on**: The first turn emits `session.updated` with the model option's value and display name and the effort option's current value and display name (`{ model: "opus", modelName: "Opus 5.6", effort: "medium", effortName: "Medium" }`), whether asked for or the agent's default; again whenever a `config_option_update` changes them. Nest records it again on each later run of the open session, which the agent does not repeat it for. No `effort` means the model has no effort setting.
- **Debug logging**: `NEST_DEBUG=acp` logs JSON-RPC traffic to stderr.

### Pi (`@anyrange/nest/pi`)

Runs [Pi](https://pi.dev) in RPC mode (`pi --mode rpc`), spawning one process per session using your local `pi` login.

`PiOptions`:

| Option     | Type                     | Default | Description                                                                                                    |
| ---------- | ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------- |
| `command`  | `string`                 | `"pi"`  | Executable path                                                                                                |
| `args`     | `string[]`               | `[]`    | Arguments placed before Nest's flags                                                                           |
| `agentDir` | `string`                 | —       | Its `PI_CODING_AGENT_DIR`: its sign-ins, settings, models and sessions ([several accounts](#several-accounts)) |
| `env`      | `Record<string, string>` | —       | Additional environment variables                                                                               |
| `label`    | `string`                 | `"Pi"`  | Display label, to tell one `pi()` from another                                                                 |

Behavior details:

- **Models**: Named as Pi does, `provider/id`: `{ provider: "pi", model: "openrouter/anthropic/claude-haiku-4.5" }`, or `model: "default"` for Pi's own. Run `pi --list-models` to list available IDs.
- **Access**: below `full`, Pi runs with its level's tools (`--no-tools` at `none`, `--tools read,grep,find,ls` at `read`, with `edit,write` at `workspace`, each with `mcp__nest__*` when Nest serves tools and `mcp__<server>__*` for each of the host's `mcpServers`) and `--no-extensions --no-context-files --no-approve`, and `--no-mcp` when there is no MCP server (when there is, the `--tools` allowlist leaves out every other MCP server's tools). `--no-extensions` also turns off Pi's own MCP support, so Nest loads it back (`--extension builtin:mcp`) with its own. Pi has no sandbox, so it does not hold `workspace` ([presets.md](presets.md#what-holds-it)). Extension `confirm` dialogs route to `permit`.
- **Questions**: An extension's `select`, `input` and `editor` dialogs are a request of kind `question`, with `permissions: "ask"`; without it, and outside a turn, they are cancelled.
- **Skills**: Passed natively via `--skill <path>`.
- **Instructions**: `--append-system-prompt`, or `--system-prompt` with `instructionsMode: "replace"`.
- **Tools**: Served with `mountMcp`, and registered by the extension Nest loads (`--extension`) from `NEST_MCP_URL` and `NEST_MCP_HEADERS`, and the host's `mcpServers` from `NEST_EXTRA_MCP_SERVERS` (renamed to what Pi takes: letters, digits, `_` and `-`), which Nest sets for that process alone and the extension removes before a command can read them.
- **Steering**: Pi's RPC `steer` command, read after the turn's current tool calls and before its next model call. A steer Pi answers after the run has settled is taken back out of Pi's queue (`clear_queue`) and declined, so it is queued as the thread's next message instead. A steer Pi never answers is `uncertain`.
- **Attachments**: An image's bytes (inline `data`, or a stored `id`) go to Pi's RPC as an image. Pi takes no other kind, nor a reference: Nest lists the rest in the prompt's text.
- **Compaction, fork and interrupting**: Pi's RPC `compact` (a model's summary, given 10 minutes); a fork copies the session file with a Pi started for nothing else (`--fork`); `run.interrupt()` aborts the turn and keeps the session.
- **Modes**: None. A `mode` asked for is not set, with a `notice`.
- **Effort**: Passed via `--thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- **Sessions**: Persisted via Pi's session file and resumed with `--session`.
- **Debug logging**: `NEST_DEBUG=pi` logs RPC records to stderr.

## Session events

A run's events are the provider's `SessionEvent` items plus Nest's own. Item IDs stay stable from `started` to `completed`.

| Event                                      | Key fields                                                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `turn.started`                             | `turn`, `session`, `model?`                                                                                                                                              |
| `session.updated`                          | `model?`, `modelName?`, `mode?`, `effort?`, `effortName?`, `notice?`; one with `model` is the whole model and effort setting                                             |
| `message.started`, `reasoning.started`     | `item`, `agent?`                                                                                                                                                         |
| `message.delta`, `reasoning.delta`         | `item`, `agent?`, `text` (live only; never stored)                                                                                                                       |
| `message.completed`, `reasoning.completed` | `item`, `agent?`, `text`, `startedAt?` (added by Nest: when it began)                                                                                                    |
| `tool.started`                             | `item`, `agent?`, `title`, `kind`, `tool?`, `input?`, `locations?`, `diffs?`, `content?`                                                                                 |
| `tool.updated`                             | `item`, `agent?`, `title?`, `kind?`, `input?`, `locations?`, `diffs?`, `content?`                                                                                        |
| `tool.output.delta`                        | `item`, `agent?`, `stream?` (`stdout` \| `stderr`), `text` (live only; never stored)                                                                                     |
| `tool.completed`                           | `item`, `agent?`, `title`, `kind`, `status` (`completed` \| `failed`), `output?`, `locations?`, `diffs?`, `content?`; in a run's log also `tool?` and `input?`           |
| `plan.updated`                             | `agent?`, `steps?` (`{ id?, text, status, priority? }`), `markdown?`: the whole plan, which a later one replaces                                                         |
| `commands.updated`                         | `commands` (`{ name, description?, hint? }`): the session's slash commands, all of them, told when they change                                                           |
| `compaction.completed`                     | `beforeTokens?`, `afterTokens?`, `summary?`: asked for, or the provider's own as its context filled                                                                      |
| `question.requested`                       | `request` (`QuestionRequest`: `{ id, title?, questions }`)                                                                                                               |
| `question.resolved`                        | `request` (ID), `answer` (`QuestionAnswer`), `by?`                                                                                                                       |
| `question.cancelled`                       | `request` (ID)                                                                                                                                                           |
| `subagent.updated`                         | `agent`, `launch?`, `title?`, `description?`, `prompt?`, `state?` (`running` \| `idle`), `stopReason?` (`end_turn`, `error`, `cancelled`), `error?`                      |
| `workflow.updated`                         | `workflow`, `launch?`, `title?`, `description?`, `phases?`, `agents?`, `state?` (`running` \| `completed` \| `failed` \| `cancelled`), `error?`, `tokens?`, `toolCalls?` |
| `permission.requested`                     | `request` (`PermissionRequest`)                                                                                                                                          |
| `permission.resolved`                      | `request` (ID), `decision`; in a run's log also `by?` (`policy`, or who answered)                                                                                        |
| `permission.cancelled`                     | `request` (ID)                                                                                                                                                           |
| `usage`                                    | `inputTokens?`, `outputTokens?`, `cachedReadTokens?`, `cachedWriteTokens?`, `reasoningTokens?`, `totalTokens?`, `contextUsed?`, `contextSize?`, `cost?`, `limit?`        |
| `turn.completed`                           | `turn`, `reply` (`{ text, output? }`)                                                                                                                                    |

An event with an `agent` is a subagent's, by the ID its provider gave it; without one it is the session's own agent's ([presets.md](presets.md#subagents)). `subagent.updated` says the rest of it, each one replacing the fields it has: `title` and `state: "running"` when it starts, `launch` (the tool call that launched it) and `prompt`, then `state: "idle"` with its `stopReason` and, where it failed, `error`. Claude Code does not show the launching call itself as a tool call, unless it was refused. A subagent's messages are never the reply. One still running when its turn or run ends, however it ends, is stored as `idle` and `cancelled` just before.

`workflow.updated` says how a workflow of the provider goes ([presets.md](presets.md#workflows)), each one replacing the fields it has; of `agents` it has only those that changed, each whole and known by its `index`.

A tool call's `locations` are the places in files it reads or changes (`{ path, line?, endLine? }`), its `diffs` the changes it makes (`{ path, oldText?, newText? }`), and its `content` what it shows besides (text, images, links: MCP's content blocks). Tool `input` and `output` are truncated to 8,000 characters of JSON if larger; so is each text of `diffs` and `content`, of which the first 50 are kept, and an image, audio or file larger than that is kept without its bytes. Nest adds `attempt.started`, `context.handoff` (what the session was told of the thread it missed: [Changing models on a thread](runs-and-threads.md#changing-models-on-a-thread)), `attempt.failed`, `turn.steered` (`turn`, `text`: a steer the turn in progress took), `turn.interrupted`, `request.opened`, `request.resolved`, `request.cancelled`, `result.rejected`, `problem.reported`, `run.paused`, and `run.resumed` around turns, and on the thread `checkpoint.captured`, `thread.forked` and `thread.rolled_back`. The store keeps a tool's updates folded into its `tool.completed` and a turn's last `usage`; `message.started`, `reasoning.started`, the deltas and `tool.updated` are live only ([runs-and-threads.md](runs-and-threads.md#events)).

## Plan usage

`nest.planUsage(provider)` reads the usage of the plan a provider is signed in with, by the provider's name, without a model turn: what T3 Code's usage page and Claude Code's `/usage` show.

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
        // "five_hour", "seven_day" or "seven_day_<model>" ("seven_day_fable"); Codex's may also be
        // "monthly" or "monthly_credits"
        id: string;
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

- It never rejects for a provider that cannot tell: `unsupported` is a provider without plan usage (every one but `claude()` and `codex()` today) or a Claude Code or Codex too old to say; `no_plan` is a login without plan limits (an API key, Bedrock, Vertex); `failed` is one that did not start or answer in time (30 seconds). Only a name Nest does not have rejects (`UnknownProvider`).
- **Claude Code**: Nest starts the machine's `claude` (the one `claude()` runs: `CLAUDE_CODE_EXECUTABLE`, the `PATH`, or `~/.local/bin`) in a temporary directory with no tools, no settings file (so no hooks, plugins or allow rules), no MCP server and no saved session, sends it the `initialize` and `get_usage` control requests of the stream-JSON protocol the Claude Agent SDK speaks, and stops it, in a second or two. No prompt is sent, so no model runs and nothing is billed. Claude Code answers from its own sign-in; Nest never reads a credential, and keeps nothing else it says (nor its stderr). `get_usage` is experimental in Claude Code, so its shape may change: what Nest cannot read is `failed`.
- Each call asks again. `nest.usage.limits()` tells every provider's at once (`[{ provider, label, usage }]`), as read in the last minute, or now with `{ refresh: true }`: use it for a page.
- **Codex**: Nest starts the machine's `codex` (`CODEX_PATH`, else the `PATH`'s) as `codex app-server` in a temporary directory, sends the app-server's JSON-RPC `initialize` and `account/rateLimits/read`, and stops it. No thread is started, so no model runs. It reads the main allowance's windows (`five_hour`, `seven_day`, or `monthly` by their length; Free and Go have a monthly one), a monthly credit limit where the account has one (`monthly_credits`), and the plan (`free`, `plus`, `pro`), and keeps nothing else Codex says. A Codex signed in with an API key has no plan limits (`no_plan`).
- During a turn, `usage` events still carry `limit` (the window the session is closest to); `planUsage` is every window at once.

A custom provider tells its own by giving its `Harness` a `planUsage` Effect (`Harness.PlanUsage` in `@anyrange/nest/effect`); `scripted(script, { planUsage })` in `@anyrange/nest/testing` answers a fixed one.

## Discovery and the catalog

A built provider's `discover` (`Harness.build(definition)` in `@anyrange/nest/effect`) says what it is without a model turn, and never fails: whether it is installed and its version, whether it is signed in (`signed_in`, `signed_out` or `unknown`), why it cannot run (`unavailable`: `not_installed`, `signed_out` or `failed`, with a message), its models, the model it runs when none is named (`defaultModel`), and how the models were read (`source`). Each model is `{ id, label, description?, aliases?, options }`, where `id` is the `model` of a selection and `options` its settings (`ModelSetting`: `effort`, `mode`, `fastMode`, `serviceTier`, `thinking` or the provider's own), each with its `kind`, `role`, values and, where the provider says it before a session, its default ([models.md](models.md#model-settings)).

| Provider        | Version, sign-in                                                                           | Models                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude()`      | Claude Code's `initialize` control request (the account), else `claude auth status --json` | The same `initialize`: every model with its effort levels, and the default effort of each, which Claude Code is then asked for model by model. Your own settings file is not read, so an `effortLevel` in it does not show. |
| `codex()`       | `codex --version`; the app-server's `account/read`                                         | The app-server's `model/list` (hidden ones left out), with each model's efforts and default; `config/read` for the model your config pins (listed first, and the default) and its effort.                                   |
| `antigravity()` | `agy --version`; signed in when its profile has a sign-in, or a key, of its own            | As `acp()`, once it is signed in; none before                                                                                                                                                                               |
| `pi()`          | `pi --version`; signed in when Pi lists a model                                            | `get_available_models` from `pi --mode rpc --no-session --offline`: only providers with credentials, as `provider/id`, with their thinking levels.                                                                          |
| `acp()`         | `initialize`'s `agentInfo`; `auth/status` where the agent has it                           | `session/options` where the agent has it (no session is opened); else a session opened in the system's temporary directory and closed. The effort option is the current model's only.                                       |

The entry also has the `account` the provider says it is signed in with (`email`, `organization`, and `plan` by its name, such as `Claude Max` or `ChatGPT Plus`), to tell two apart by. It is for the host: `list_providers` leaves it out, and so does `GET /catalog` unless the server lets requests [manage providers](../integrations/http.md#providers-and-sign-ins). A model has `contextWindow` once a run on it said how much it holds, and `hidden` or `custom` where [a person said so](#providers-a-person-sets-up).

`claude()` and `codex()` ask the machine's `claude` and `codex`, which their adapters run; with none, or with a `command` of your own, they ask the adapter as `acp()` does. Each start is a process with nothing it would load or keep, in the system's temporary directory; none runs a model.

The catalog gathers this for every provider Nest has, with its capabilities and its access table (whether, and by what, it holds each access: [presets.md](presets.md#what-holds-it)), keeps each answer for 5 minutes, and asks again on `refresh`. A provider that does not answer within `timeout` (default 30 seconds) is listed `failed`; one whose program is not on `PATH` is `not_installed`, with what to install or set. A provider without `discover` is listed as installed, `auth: "unknown"`, with no models: its models are whatever its agent takes, and Nest passes any model to it as given. `scripted(script, { discovery })` in `@anyrange/nest/testing` says a fixed one.

It is on every surface:

| Where                   | How                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `@anyrange/nest`        | `await nest.catalog({ refresh? })`: `CatalogEntry[]`                                |
| `@anyrange/nest/effect` | `nest.catalog({ refresh? })` on the `Nest` service                                  |
| HTTP                    | `GET /catalog?refresh=1` ([http.md](../integrations/http.md))                       |
| MCP                     | the `list_providers` tool ([mcp.md](../integrations/mcp.md))                        |
| CLI                     | `nest catalog [--refresh] [--json]` ([cli.md](../integrations/cli.md#nest-catalog)) |

A dispatch checks its models against it: a provider Nest lacks, or a model the catalog lists its provider's models without, fails at dispatch with what there is; where the catalog lists no models for a provider, the model is passed through.

## Signing in and out

`nest.auth` signs a provider in and out from your product, also when the person's browser is on another machine than Nest. The provider's own program does it and keeps the credentials: Nest passes a pasted code or a key on once, and never stores, logs or reports one. Whether a provider _is_ signed in is the catalog's `auth`; `nest.auth` has where a sign-in is.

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

| Method                                    | What it does                                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `state(provider)`                         | The state now: `phase`, `methods` (none where Nest cannot sign it in), `canSignOut`, and the sign-in's own |
| `watch(provider, { signal? })`            | The state now, then each new one, until the provider is removed                                            |
| `signIn(provider, { method?, browser? })` | Starts one, by the first method unless you name one. Asked again while it is under way, it is the same one |
| `respond(provider, answer)`               | Answers the interaction. One it does not take is `AuthError` `invalid_response`, and can be given again    |
| `cancel(provider, { flow? })`             | Stops it, and the provider's program, and waits until it has                                               |
| `signOut(provider)`                       | Signs out, for every program on the machine that shares the sign-in                                        |

`state.interaction`, while the phase is `waiting`, is one of:

| `type`        | Show                                                      | Answer (`response`)                                                                                                                                                                  |
| ------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser`     | A link to `url`                                           | With `acceptsCode`, the code the page ends with: `{ type: "code", code }`. With `requiresConsent`, leave to open it: `{ type: "browser", action: "accept" \| "decline" }`. Else none |
| `deviceCode`  | A link to `url`, and `userCode` to type there             | None                                                                                                                                                                                 |
| `credentials` | An input for each of `fields` (`{ name, label, secret }`) | `{ type: "credentials", values: { [name]: value } }`                                                                                                                                 |

What each provider offers:

| Provider        | Methods                                                   | With `browser: "remote"` (default)             | With `browser: "local"`       |
| --------------- | --------------------------------------------------------- | ---------------------------------------------- | ----------------------------- |
| `claude()`      | `claudeai`, `console`, `sso` (`claude auth login`)        | A page that ends with a code to paste          | A page alone (not on Windows) |
| `codex()`       | `chatgpt`, `apiKey` (the app-server's `account/login`)    | `chatgpt`: a device code                       | `chatgpt`: a page alone       |
| `antigravity()` | `google`; none where it runs on a key                     | Google's page, which ends with a code to paste | The same                      |
| `acp()`         | Those its `initialize` lists that need no terminal        | The page it asks to open, with consent         | The same                      |
| `pi()`          | None: sign in with `pi` on the machine, or a key in `env` |                                                |                               |

- **`browser: "local"`** is for a browser on the machine Nest runs on: the page answers to a port of `localhost`, so there is nothing to paste.
- **A device code** must be allowed in ChatGPT's security settings; where it is not, the sign-in fails and says so.
- **`claude()` and `codex()` with a `command` of their own** are signed in as `acp()` is, by what that command offers.
- **When a sign-in has ended**, however it did, and after a sign-out, the provider is started anew for the next run, the catalog asks it again, and idle sessions close. A run in progress finishes as it was signed in; threads go on with their sessions.
- **One at a time for each provider**; another is `AuthError` `in_progress`. One not finished in 10 minutes fails. `harnesses.set` and `remove` stop the replaced provider's, and closing Nest stops them all.
- **`AuthError`** has a `reason` (`unsupported`, `not_installed`, `unknown_method`, `in_progress`, `not_waiting`, `invalid_response`, `failed`) and a message fit for the person. A sign-in that fails once started is not thrown: its state is `failed`, with the `message`.
- **This process's alone**, as `nest.harnesses` is: call it in the process the runs run in. A sign-in under way ends with it.

Two providers whose programs share one sign-in (two `claude()` with the same `CLAUDE_CONFIG_DIR`) are signed in and out together, but only the one you named is started anew: `set` the other again, or `catalog({ refresh: true })`. A cooldown from the account before stays until its limit resets.

**Who may call it.** The state has the page and the code of a sign-in under way, and whoever finishes it chooses the account your runs are billed to. Nest's MCP server and CLI have none of this, and its HTTP routes only [where the server says so](../integrations/http.md#providers-and-sign-ins): otherwise give it routes of your own, behind your own check of who is asking. `@anyrange/nest/schemas` has `AuthState` and `AuthAnswer` to read them with, in a browser too.

## Writing a custom provider

In plain TypeScript, use `defineHarness` ([A provider of your own](../integrations/harness.md)). With Effect, use `Harness.define(build)` from `@anyrange/nest/effect` to make one of your own, for `createNest({ providers })` and the Effect API alike. What runs a provider is a `Harness`:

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
    readonly compaction?: boolean;
    readonly fork?: boolean;
    readonly modes?: boolean;
    readonly questions?: boolean;
    readonly externalMcp?: boolean;
    /** Its agent quotes the keys of a tool's input (`"\\"effort\\""`): Nest reads each once. */
    readonly quotesKeys?: boolean;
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
    // What is left out, it does not do.
    readonly compaction?: boolean;
    readonly fork?: boolean;
    readonly modes?: boolean;
    readonly questions?: boolean;
    readonly externalMcp?: boolean;
  };
  readonly prompt: (input: Input) => Stream<SessionEvent, HarnessError>;
  /**
   * Only with `capabilities.steer`. Never fails: `declined` when no turn can take it (it was not
   * delivered), `uncertain` when it was sent and no answer came.
   */
  readonly steer?: (input: Input) => Effect<"accepted" | "declined" | "uncertain">;
  /** Only with `capabilities.compaction`: between turns, keeping what `instructions` ask for. */
  readonly compact?: (options?: {
    instructions?: string;
  }) => Effect<CompactionResult, HarnessError>;
  /** Only with `capabilities.fork`: the ID of a copy that `open` resumes; this one goes on. */
  readonly fork?: () => Effect<{ id: string }, HarnessError>;
  /** Ends the turn where it is, with `turn.completed` and what it has; the session goes on. */
  readonly interrupt?: () => Effect<void, HarnessError>;
  /** Only with `capabilities.modes`. */
  readonly setMode?: (mode: string) => Effect<void, HarnessError>;
  /**
   * Between turns, changes the model (left out: it stays) or the effort in place. Without it, or
   * when it fails, Nest opens the session again on the new settings, resumed.
   */
  readonly setModel?: (settings: { model?: string; effort?: string }) => Effect<void, HarnessError>;
  readonly background?: Background; // the turns its agent begins by itself, and what it left running
  readonly cancel: Effect<void>;
  readonly isClosed?: () => boolean; // closed or abandoned: not to be used again
  readonly close: Effect<void>;
}

interface Input {
  readonly text: string;
  /** Empty unless the session has `capabilities.attachments`: Nest puts them in `text` otherwise. */
  readonly attachments: ReadonlyArray<Attachment>; // { path | url | data | id, mediaType?, name? }
}

interface SessionOptions {
  readonly cwd: string;
  readonly model: string | undefined;
  readonly instructions: string;
  /** `append` (the default) adds to the harness's own system prompt; `replace` takes its place. */
  readonly instructionsMode?: "append" | "replace";
  /** What the host knows of the moment, for the agent to read beside the instructions. */
  readonly context?: string;
  /** The session's tools: `list` (MCP descriptors) and `call(name, input)`, which never fails. */
  readonly tools: ToolSet;
  /** Serves `tools` over MCP for the session's scope; `undefined` when there are none. */
  readonly mountMcp: Effect<McpEndpoint | undefined, never, Scope>;
  /** The host's MCP servers, for a harness with `externalMcp`. Their `env` and `headers` may hold secrets. */
  readonly mcpServers?: ReadonlyArray<McpServerConfig>;
  readonly output: Record<string, unknown> | undefined;
  readonly resume: string | undefined;
  /** Opened under `enforce: "best"` even where `access` says it is not held: do the nearest. */
  readonly access: {
    readonly level: "none" | "read" | "workspace" | "full";
    readonly permissions: "auto" | "ask";
    readonly network: boolean;
  };
  /** Where it cannot set itself up to hold `access`: `strict` (the default) fails, `best` goes on. */
  readonly enforce?: "strict" | "best";
  /** Given, its agent may launch subagents, which call no more of `tools` than these. */
  readonly subagents?: false | { readonly tools: ReadonlyArray<string> };
  readonly effort: string | undefined;
  /** For a harness with `modes`; never more than `access` gives. */
  readonly mode?: string;
  /** The model's other settings, by their `ModelSetting` `id` (`fastMode`, `serviceTier`, ...). */
  readonly modelOptions?: Record<string, string | boolean | number>;
  readonly skills: ReadonlyArray<{ name: string; description: string; path: string }>;
  readonly permit: (request: PermissionRequest) => Effect<Decision>;
  /** Puts a question to the person; there only with `permissions: "ask"`. */
  readonly ask?: (request: QuestionRequest) => Effect<QuestionAnswer>;
}
```

A provider whose agent runs in another process runs `mountMcp` in `open` and gives the agent the endpoint: a loopback address and a bearer token of the session's own, served until the session's scope closes. A provider whose agent runs in Nest's process declares `inProcessTools`, calls `tools.call` directly, and never runs `mountMcp`, so no server is opened for it. A provider declares a session capability only where it does the thing natively: Nest makes up for the rest (a steer becomes the next message, attachments become lines of text, a fork is told the thread), or says it cannot (`UnsupportedCapability` for a compaction).

Helpers in `Harness` (`@anyrange/nest/effect`):

- `Harness.define(build)`: wraps a scoped build Effect into an opaque definition.
- `Harness.turn({ session, model }, (turn) => ...)`: creates the `SessionEvent` stream; `turn` provides `emit`, `text("message" | "reasoning", chunk)`, `endText`, `lastMessage`, `ask(permit, request)`, `question(ask, request)` (reports `question.requested` and `question.resolved`), and `release`.
- `Harness.runTurn(stream, onEvent?)`: drains a turn stream to its `Reply`.
- `Harness.classifyFailure(message)`: classifies an error message into a `HarnessError` kind (`usage_limit`, `auth` or `provider`).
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
  sandboxed?: boolean; // a command the provider runs in its own sandbox once allowed
};

type Decision = {
  outcome: "allow_once" | "allow_always" | "reject";
  reason?: string;
};
```

### Question types

```ts
type QuestionRequest = {
  id: string;
  title?: string;
  questions: Array<{
    id: string; // what its answer is keyed by
    header?: string;
    prompt: string;
    options?: Array<{ id: string; label: string; description?: string }>; // none: free text
    multiSelect?: boolean;
    allowFreeText?: boolean;
    placeholder?: string;
  }>;
};

type QuestionAnswer = {
  answers: Record<string, string | string[]>; // an option's id or the text, by question id
  cancelled?: boolean; // the person declined to answer
};

type RequestAnswer = Decision | QuestionAnswer; // `outcome` or `answers`, never both
```
