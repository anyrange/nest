// `nest catalog`, `nest model`, `nest run`, `nest serve`, `nest mcp`, `nest thread`, `nest cancel`, `nest answer`, `nest steer`,
// `nest export` and `nest workspace`, on a project directory (`nest/project`), whose store is
// SQLite in `.nest/nest.db` unless its config says otherwise. `run`, `serve` and `mcp` work runs
// when no other process does (they are the store's worker); the rest are clients of the store,
// which change it through commands the worker reads. Activity goes to stderr, the result to
// stdout. Exit codes: 0 answered, 1 failed, 130 interrupted (a cancelled run counts as
// interrupted).
import { randomBytes } from "node:crypto";

import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { withCauses } from "@nest/core/errorText";
import {
  RunCancelled,
  RunInterrupted,
  SteerError,
  storedErrorMessage,
  ThreadError,
  UnknownRun,
} from "@nest/core/Errors";
import type * as Access from "@nest/core/Access";
import type * as Events from "@nest/core/Events";
import * as Agents from "@nest/core/Agents";
import * as Catalog from "@nest/core/Catalog";
import { HarnessError } from "@nest/core/Harness";
import type * as Harness from "@nest/core/Harness";
import * as Http from "@nest/core/Http";
import type * as Limits from "@nest/core/Limits";
import type * as Lineups from "@nest/core/Lineups";
import type * as Models from "@nest/core/Models";
import type * as Machine from "@nest/core/Machine";
import * as Nest from "@nest/core/Nest";
import type * as ProviderRecord from "@nest/core/ProviderRecord";
import * as Schedules from "@nest/core/Schedules";
import type * as Store from "@nest/core/Store";
import * as Usage from "@nest/core/Usage";
import type * as Workspace from "@nest/core/Workspace";
import * as Builtins from "./Builtins.ts";
import * as McpServer from "./McpServer.ts";
import * as Project from "./project/index.ts";

const isHarnessError = Schema.is(HarnessError);
const isRunCancelled = Schema.is(RunCancelled);
const isRunInterrupted = Schema.is(RunInterrupted);

const text = (event: Events.Fields, field: string): string | undefined => {
  const value = event[field];
  return typeof value === "string" ? value : undefined;
};

const actorName = (actor: Events.Actor | undefined) =>
  actor === undefined ? "" : ` by ${actor.label ?? `${actor.kind} ${actor.id}`}`;

/**
 * Writes a run's activity as lines through the `Console` in context, so a test's `TestConsole`
 * takes them. The agent's text is written a line at a time.
 */
export const activity = (console: Console.Console) => {
  let partial = "";
  /** The subagents it has told of, by their IDs, with their titles. */
  const subagents = new Map<string, string>();
  const flush = () => {
    if (partial !== "") {
      console.error(partial);
    }
    partial = "";
  };
  const line = (message: string) => {
    flush();
    console.error(message);
  };
  const onEvent = (feed: Events.FeedEvent) => {
    const event = feed.event;
    // A subagent's text is its own: the console follows the agent's.
    if (event["agent"] !== undefined && /^(message|reasoning)\./.test(event.type)) {
      return;
    }
    switch (event.type) {
      case "message.delta": {
        const lines = `${partial}${text(event, "text") ?? ""}`.split("\n");
        partial = lines.pop() ?? "";
        for (const each of lines) {
          console.error(each);
        }
        return;
      }
      case "message.completed":
        flush();
        return;
      case "attempt.started":
        return line(`[nest] model ${text(event, "model") ?? ""}`);
      case "attempt.skipped":
        return line(`[nest] skipped ${text(event, "model") ?? ""}: ${text(event, "reason") ?? ""}`);
      case "attempt.failed": {
        const error = event["error"];
        const message = Schema.is(Schema.Struct({ message: Schema.String }))(error)
          ? error.message
          : "";
        return line(`[nest] ${text(event, "model") ?? ""} failed: ${message.split("\n")[0]}`);
      }
      case "subagent.updated": {
        const id = text(event, "agent") ?? "";
        const known = subagents.get(id);
        const title = text(event, "title") ?? known ?? "";
        subagents.set(id, title);
        if (known === undefined) {
          line(`[subagent] ${title}`);
        }
        const why = text(event, "stopReason");
        if (why !== undefined && why !== "end_turn") {
          line(`[subagent] ${title} (${text(event, "error") ?? why})`);
        }
        return;
      }
      case "workflow.updated": {
        const id = text(event, "workflow") ?? "";
        const known = subagents.get(id);
        const title = text(event, "title") ?? known ?? "";
        subagents.set(id, title);
        const state = text(event, "state");
        if (known === undefined || (state !== undefined && state !== "running")) {
          line(`[workflow] ${title}${known === undefined ? "" : ` (${state})`}`);
        }
        return;
      }
      case "tool.started":
        return line(`[tool] ${text(event, "title") ?? text(event, "tool") ?? ""}`);
      case "tool.completed":
        if (event["status"] === "failed") {
          line(`[tool] ${text(event, "title") ?? text(event, "tool") ?? ""} (failed)`);
        }
        return;
      case "step.started":
        return line(`[step] ${text(event, "step") ?? ""}`);
      case "step.progress":
        return line(`[step] ${text(event, "step") ?? ""}: ${text(event, "message") ?? ""}`);
      case "step.failed": {
        const error = event["error"];
        const message = Schema.is(Schema.Struct({ message: Schema.String }))(error)
          ? error.message
          : "";
        return line(`[step] ${text(event, "step") ?? ""} failed: ${message.split("\n")[0]}`);
      }
      case "request.opened": {
        const payload = event["payload"];
        const title = Schema.is(Schema.Struct({ title: Schema.String }))(payload)
          ? payload.title
          : "";
        return line(`[nest] ${text(event, "request") ?? ""} asks: ${title}`);
      }
      case "request.resolved": {
        const response = event["response"];
        const outcome = Schema.is(Schema.Struct({ outcome: Schema.String }))(response)
          ? response.outcome
          : "answered";
        return line(`[nest] ${text(event, "request") ?? ""}: ${outcome}`);
      }
      case "session.updated": {
        const notice = text(event, "notice");
        const model = text(event, "modelName") ?? text(event, "model");
        const effort = text(event, "effortName") ?? text(event, "effort");
        if (notice !== undefined) {
          return line(`[nest] ${notice}`);
        }
        if (model !== undefined) {
          return line(`[nest] on ${model}${effort === undefined ? "" : `, effort ${effort}`}`);
        }
        if (effort !== undefined) {
          return line(`[nest] effort ${effort}`);
        }
        return;
      }
      case "result.rejected": {
        const failures = event["failures"];
        const list = Array.isArray(failures) ? failures.map(String) : [];
        return line(
          `[nest] result ${String(event["attempt"])} rejected (${String(event["by"])})${list.length === 0 ? "" : `: ${list.join("; ")}`}`,
        );
      }
      case "turn.steered": {
        const input = event["input"];
        const said = Schema.is(Schema.Struct({ text: Schema.String }))(input) ? input.text : "";
        return line(`[nest] steered: ${said}`);
      }
      case "problem.reported":
        return line(`[nest] problem: ${text(event, "problem") ?? ""}`);
      case "run.paused":
        return line(`[nest] paused for a usage limit until ${text(event, "until") ?? "its reset"}`);
      case "run.resumed":
        return line("[nest] resumed");
      default:
        return;
    }
  };
  return { onEvent, flush };
};

const root = Flag.String("root").pipe(
  Flag.withDescription("The project's directory. Default: the working directory."),
  Flag.withDefault("."),
);

/**
 * Nest for `root`, on Node's services and `fetch`. `auto`: the store's worker when no other
 * process is; `client`: never, for a command that only reads or changes the store.
 */
const nestLayer = (root: string, role: Nest.Role) =>
  Layer.unwrap(
    Effect.map(Project.load(root), (project) => Builtins.layer({ ...project, role })),
  ).pipe(Layer.provideMerge(FetchHttpClient.layer));

const withNest = <A, E, R>(
  root: string,
  effect: Effect.Effect<A, E, R>,
  role: Nest.Role = "client",
) => report(effect.pipe(Effect.provide(nestLayer(root, role))));

/**
 * Prints a failure as `[nest] message` with its causes (the operator's own terminal is where an
 * agent's stderr belongs), and stops a cancelled run as an interrupt.
 */
const report = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error) => {
      if (
        isRunCancelled(error) ||
        isRunInterrupted(error) ||
        (isHarnessError(error) && error.kind === "cancelled")
      ) {
        return Effect.interrupt;
      }
      return Console.error(`\n[nest] ${withCauses(error)}`).pipe(
        Effect.andThen(Effect.fail(error)),
      );
    }),
  );

class BadData extends Schema.TaggedError<BadData>()("BadData", {
  flag: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.flag} must be JSON.`;
  }
}

class BadExport extends Schema.TaggedError<BadExport>()("BadExport", {}) {
  override get message(): string {
    return "Give --thread or --run, one of them.";
  }
}

const parseData = (json: string, flag = "--data") =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(json).pipe(
    Effect.mapError((cause) => new BadData({ flag, cause })),
  );

/** `--attach`: a URL (`https://...`) or a path, from the agent's working directory. */
const attachmentOf = (value: string): Harness.Attachment =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? { url: value } : { path: value };

/** The access flags `run` and `schedule add` take: the shape every surface takes. */
const accessFlags = {
  access: Flag.Literals("access", ["none", "read", "workspace", "full"]).pipe(
    Flag.withDescription("What the harness's own tools may do, instead of the agent's."),
    Flag.optional,
  ),
  noShell: Flag.Boolean("no-shell").pipe(
    Flag.withDescription("Take the harness's own shell away (its file tools stay)."),
    Flag.withDefault(false),
  ),
  noNetwork: Flag.Boolean("no-network").pipe(
    Flag.withDescription("Take the network away from the harness's own tools."),
    Flag.withDefault(false),
  ),
  enforce: Flag.Literals("enforce", ["strict", "best"]).pipe(
    Flag.withDescription(
      "strict refuses a harness that cannot hold the access; best runs with a notice.",
    ),
    Flag.optional,
  ),
  permissions: Flag.Literals("permissions", ["auto", "ask"]).pipe(
    Flag.withDescription(
      "auto answers permission requests by the access; ask waits for `nest answer`.",
    ),
    Flag.optional,
  ),
};

/** The access flags as a dispatch's `access` (`{ level?, network?, shell?, enforce? }`) and `permissions`. */
const accessOfFlags = (input: {
  readonly access: Option.Option<Access.Level>;
  readonly noShell: boolean;
  readonly noNetwork: boolean;
  readonly enforce: Option.Option<Access.Enforce>;
  readonly permissions: Option.Option<Access.Permissions>;
}): { readonly access?: Events.RunAccess; readonly permissions?: Access.Permissions } => {
  const given =
    Option.isSome(input.access) || input.noShell || input.noNetwork || Option.isSome(input.enforce);
  return {
    ...(given
      ? {
          access: {
            ...(Option.isSome(input.access) ? { level: input.access.value } : {}),
            ...(input.noNetwork ? { network: false } : {}),
            ...(input.noShell ? { shell: false } : {}),
            ...(Option.isSome(input.enforce) ? { enforce: input.enforce.value } : {}),
          },
        }
      : {}),
    ...(Option.isSome(input.permissions) ? { permissions: input.permissions.value } : {}),
  };
};

const attach = Flag.String("attach").pipe(
  Flag.withDescription("A file (path) or resource (URL) the message refers to; repeat for more."),
  Flag.atLeast(0),
);

/** `--workspace`: `current`, `worktree`, or a directory. */
const workspaceOf = (value: string, directory: string): Workspace.Choice =>
  value === "current" || value === "worktree" ? value : { path: directory };

/**
 * `[agent] message`: `--agent` if given, else a first word that names one of the agents (and is
 * not the whole message), else Nest's own.
 */
const agentAndWords = (
  nest: Nest.Nest["Service"],
  flag: Option.Option<string>,
  message: ReadonlyArray<string>,
): readonly [string, ReadonlyArray<string>] => {
  if (Option.isSome(flag)) {
    return [flag.value, message];
  }
  const [first, ...rest] = message;
  return first !== undefined && rest.length > 0 && nest.agents.has(first)
    ? [first, rest]
    : [Agents.DEFAULT, message];
};

const runCommand = Command.make(
  "run",
  {
    message: Argument.String("message").pipe(
      Argument.withDescription(
        "[agent] message: the message, its words joined with spaces; a first word that names one of the project's agents (and is not the whole message) is that agent. Default: Nest's own agent.",
      ),
      Argument.variadic({ min: 1 }),
    ),
    agent: Flag.String("agent").pipe(
      Flag.withDescription("The agent, by name. Default: the first word, or Nest's own."),
      Flag.optional,
    ),
    thread: Flag.String("thread").pipe(
      Flag.withDescription("Go on with this thread, by its id. Default: a new one."),
      Flag.optional,
    ),
    key: Flag.String("key").pipe(
      Flag.withDescription("Go on with the agent's thread of this key, or start one with it."),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("The project a new thread is in. Default: the config's, or default."),
      Flag.optional,
    ),
    title: Flag.String("title").pipe(
      Flag.withDescription("The thread's title, for a new thread. Default: the message."),
      Flag.optional,
    ),
    supersede: Flag.String("supersede").pipe(
      Flag.withDescription(
        "Cancel the thread's unfinished runs sent with this key before this one starts.",
      ),
      Flag.optional,
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription(
        "A model to run on, as harness/model (`nest catalog` lists them); repeat for a failover list. Default: the agent's, the config's, the one `nest model set` saved, else the first available harness's own.",
      ),
      Flag.atLeast(0),
    ),
    effort: Flag.String("effort").pipe(
      Flag.withDescription("The model's effort, one the catalog lists for it."),
      Flag.optional,
    ),
    instructions: Flag.String("instructions").pipe(
      Flag.withDescription("Instructions for the run, after the agent's own."),
      Flag.optional,
    ),
    ...accessFlags,
    cwd: Flag.String("cwd").pipe(
      Flag.withDescription("Where the agent works, from its workspace. Default: the workspace."),
      Flag.optional,
    ),
    workspace: Flag.String("workspace").pipe(
      Flag.withDescription(
        "Where the run works: current (the root), worktree (a worktree of the thread's own), or a directory.",
      ),
      Flag.optional,
    ),
    worktree: Flag.String("worktree").pipe(
      Flag.withDescription("Work in this worktree, by its id (`nest workspace ls`)."),
      Flag.optional,
    ),
    ref: Flag.String("ref").pipe(
      Flag.withDescription("The commit, branch or tag the run's worktree is put at."),
      Flag.optional,
    ),
    data: Flag.String("data").pipe(
      Flag.withDescription("The thread's creation data, as JSON, for a new thread."),
      Flag.optional,
    ),
    runData: Flag.String("run-data").pipe(
      Flag.withDescription("This run's own data, as JSON, for its tools and its check."),
      Flag.optional,
    ),
    attach,
    root,
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print the whole run as JSON."),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(function* (input) {
    const path = yield* Path.Path;
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const log = activity(yield* Console.Console);
      const workspace = Option.isSome(input.worktree)
        ? { worktree: input.worktree.value }
        : Option.isSome(input.workspace)
          ? workspaceOf(input.workspace.value, path.resolve(input.workspace.value))
          : undefined;
      const [agent, words] = agentAndWords(nest, input.agent, input.message);
      const access = accessOfFlags(input);
      const models =
        input.model.length > 1
          ? { models: input.model }
          : input.model.length === 1 && input.model[0] !== undefined
            ? { model: input.model[0] }
            : {};
      const started = yield* nest.dispatch(agent, {
        message: words.join(" "),
        ...models,
        ...(Option.isSome(input.effort) ? { options: { effort: input.effort.value } } : {}),
        ...(Option.isSome(input.instructions) ? { instructions: input.instructions.value } : {}),
        ...access,
        ...(Option.isSome(input.thread) ? { thread: input.thread.value } : {}),
        ...(Option.isSome(input.key) ? { key: input.key.value } : {}),
        ...(Option.isSome(input.project) ? { project: input.project.value } : {}),
        ...(Option.isSome(input.title) ? { title: input.title.value } : {}),
        ...(Option.isSome(input.supersede) ? { supersede: input.supersede.value } : {}),
        ...(Option.isSome(input.cwd) ? { cwd: input.cwd.value } : {}),
        ...(workspace === undefined ? {} : { workspace }),
        ...(Option.isSome(input.ref) ? { ref: input.ref.value } : {}),
        ...(input.attach.length > 0 ? { attachments: input.attach.map(attachmentOf) } : {}),
        ...(Option.isSome(input.data) ? { data: yield* parseData(input.data.value) } : {}),
        ...(Option.isSome(input.runData)
          ? { runData: yield* parseData(input.runData.value, "--run-data") }
          : {}),
        actor: { kind: "user", id: "cli" },
      });
      yield* Console.error(
        `[nest] ${started.agent}, thread ${started.thread}, run ${started.id}${(yield* nest.role) === "client" ? " (run by the store's worker)" : ""}`,
      );
      const printer = yield* started.events().pipe(
        Stream.runForEach((event) => Effect.sync(() => log.onEvent(event))),
        Effect.ignore,
        Effect.forkScoped,
      );
      // Interrupting the command (Ctrl-C) cancels the run before Nest closes.
      const result = yield* started.await.pipe(
        Effect.onInterrupt(() => Effect.ignore(started.cancel({ reason: "interrupted" }))),
        // The printer ends at the event that settles the run: it may be a little behind.
        Effect.ensuring(
          Fiber.await(printer).pipe(
            Effect.timeout("2 seconds"),
            Effect.ignore,
            Effect.andThen(Fiber.interrupt(printer)),
            Effect.andThen(Effect.sync(log.flush)),
          ),
        ),
        // Cancelled from elsewhere: by another process, or a later run with its supersede key.
        Effect.tapError((error) =>
          isRunCancelled(error)
            ? Console.error(
                error.supersededBy === undefined
                  ? `[nest] cancelled${actorName(error.by)}`
                  : `[nest] superseded by ${error.supersededBy}`,
              )
            : Effect.void,
        ),
      );
      const typed = nest.agents.get(started.agent)?.result !== undefined;
      if (result.worktree !== undefined) {
        const { worktree, branch, commits, uncommitted } = result.worktree;
        yield* Console.error(
          `[nest] worktree ${worktree}${branch === undefined ? "" : ` on ${branch}`}: ${commits.length === 1 ? "1 commit" : `${commits.length} commits`}${uncommitted ? ", uncommitted changes left" : ""}`,
        );
        for (const { sha, subject } of commits) {
          yield* Console.error(`[nest]   ${sha.slice(0, 12)} ${subject}`);
        }
      }
      yield* Console.log(
        input.json
          ? JSON.stringify(
              { run: started.id, agent: started.agent, thread: started.thread, ...result },
              null,
              2,
            )
          : typed
            ? JSON.stringify(result.output, null, 2)
            : result.text,
      );
    });
    return yield* withNest(input.root, Effect.scoped(program), "auto");
  }),
).pipe(Command.withDescription("Send an agent one message and print its answer."));

/** `nest serve` was given flags it cannot serve with. */
class ServeOptionsError extends Schema.TaggedError<ServeOptionsError>()("ServeOptionsError", {
  issue: Schema.String,
}) {
  override get message(): string {
    return this.issue;
  }
}

/** Whether a host the server binds is every address (`0.0.0.0`, `::`), not one name. */
const isWildcard = (host: string) => host === "0.0.0.0" || host === "::" || host === "[::]";

const serveCommand = Command.make(
  "serve",
  {
    port: Flag.Int("port").pipe(Flag.withDescription("Default: $PORT, else 3000."), Flag.optional),
    host: Flag.String("host").pipe(Flag.withDefault("127.0.0.1")),
    token: Flag.String("token").pipe(
      Flag.withDescription(
        "The bearer token every request needs. Default: $NEST_TOKEN, else one generated and printed.",
      ),
      Flag.optional,
    ),
    noAuth: Flag.Boolean("no-auth").pipe(
      Flag.withDescription("Take requests with no token: only on a loopback host."),
      Flag.withDefault(false),
    ),
    allowedHost: Flag.String("allowed-host").pipe(
      Flag.withDescription(
        "A Host requests may name besides the loopback ones and --host (name, or name:port); repeat for more.",
      ),
      Flag.atLeast(0),
    ),
    allowedOrigin: Flag.String("allowed-origin").pipe(
      Flag.withDescription(
        "A browser origin requests may come from (https://app.example); repeat for more. Default: none.",
      ),
      Flag.atLeast(0),
    ),
    raiseAccess: Flag.Boolean("raise-access").pipe(
      Flag.withDescription(
        "Let a dispatch ask for more access than its agent's own, or auto where it asks.",
      ),
      Flag.withDefault(false),
    ),
    manage: Flag.Boolean("manage").pipe(
      Flag.withDescription(
        "Let requests set up providers and sign them in and out: who has the token may then run any program here.",
      ),
      Flag.withDefault(false),
    ),
    root,
  },
  // Untraced: a span that lasts the whole process would parent everything the server does.
  Effect.fnUntraced(function* (input) {
    const path = yield* Path.Path;
    const directory = path.resolve(input.root);
    const port = Option.isSome(input.port)
      ? input.port.value
      : yield* report(Config.Port("PORT").pipe(Config.withDefault(3000)));
    const bound = input.host.toLowerCase();
    const loopback = Http.isLoopback(bound.replace(/^\[(.*)\]$/, "$1"));
    if (input.noAuth && Option.isSome(input.token)) {
      return yield* report(
        Effect.fail(new ServeOptionsError({ issue: "Give --token or --no-auth, not both." })),
      );
    }
    if (input.noAuth && !loopback) {
      return yield* report(
        Effect.fail(
          new ServeOptionsError({
            issue: `--no-auth serves only a loopback host (127.0.0.1, localhost, ::1), not ${input.host}: give a token instead.`,
          }),
        ),
      );
    }
    const fromEnv = yield* Config.option(Config.Redacted("NEST_TOKEN"));
    const legacy = yield* Config.option(Config.Redacted(McpServer.LEGACY_TOKEN_VARIABLE));
    if (Option.isNone(fromEnv) && Option.isSome(legacy)) {
      yield* Console.error(
        `[nest] ${McpServer.LEGACY_TOKEN_VARIABLE} is read as NEST_TOKEN, which now guards every route; rename it.`,
      );
    }
    const given = Option.isSome(input.token)
      ? Option.some(Redacted.make(input.token.value))
      : Option.orElse(fromEnv, () => legacy);
    if (!input.noAuth && Option.isSome(given) && String(Redacted.value(given.value)) === "") {
      return yield* report(
        Effect.fail(
          new ServeOptionsError({
            issue:
              "The configured bearer token is empty: give a non-empty token (--token / NEST_TOKEN) or unset it to generate one.",
          }),
        ),
      );
    }
    const token: Redacted.Redacted | false = input.noAuth
      ? false
      : Option.getOrElse(given, () => Redacted.make(randomBytes(32).toString("base64url")));
    const boundHost = bound.includes(":") && !bound.startsWith("[") ? `[${bound}]` : bound;
    const options: Http.Options = {
      token,
      allowedHosts: [...(loopback || isWildcard(bound) ? [] : [boundHost]), ...input.allowedHost],
      allowedOrigins: input.allowedOrigin,
      raiseAccess: input.raiseAccess,
      manage: input.manage,
    };
    // app.ts is the project's route layer, imported at run time: that it is a layer is all that
    // can be checked of it.
    // oxlint-disable-next-line quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a layer imported at run time
    const app = (yield* report(Project.loadApp(directory))) as unknown as
      | ReturnType<typeof Http.routes>
      | undefined;
    const own = Layer.mergeAll(Http.routes(options), McpServer.route(token, options));
    // The app's routes authenticate themselves (a webhook checks its signature): they get the
    // Host and Origin checks, not the token.
    const routes =
      app === undefined
        ? own
        : Layer.mergeAll(own, app.pipe(Layer.provide(Http.guard(options, "boundary"))));
    const server = Http.serve(routes, { port, host: input.host }).pipe(
      Layer.provide(nestLayer(directory, "auto")),
    );
    const url = `http://${input.host.includes(":") && !input.host.startsWith("[") ? `[${input.host}]` : input.host}:${port}`;
    yield* Console.error(
      `[nest] serving ${directory} on ${url}${app === undefined ? " (no app.ts: Nest's routes only)" : ""}, MCP at /mcp`,
    );
    if (token === false) {
      yield* Console.error(
        "[nest] no authentication (--no-auth): any process on this machine may call it.",
      );
    } else {
      if (Option.isNone(given)) {
        yield* Console.error(
          `[nest] token (generated; set NEST_TOKEN or --token to keep one): ${Redacted.value(token)}`,
        );
      }
      yield* Console.error(
        `[nest] call it with: curl -H "Authorization: Bearer $NEST_TOKEN" -H "content-type: application/json" -d '{"message":"hello"}' ${url}/dispatch`,
      );
    }
    if (isWildcard(bound) && input.allowedHost.length === 0) {
      yield* Console.error(
        "[nest] bound to every address: requests are taken by a loopback Host only; give --allowed-host for the names it is reached by.",
      );
    }
    return yield* report(Layer.launch(server));
  }),
).pipe(Command.withDescription("Serve Nest's routes and the project's app.ts until stopped."));

const mcpCommand = Command.make(
  "mcp",
  { root },
  Effect.fnUntraced(function* (input) {
    // stdout carries the protocol: logs go to stderr.
    return yield* report(McpServer.stdio.pipe(Effect.provide(nestLayer(input.root, "auto")))).pipe(
      Effect.provideService(References.LogToStderr, true),
    );
  }),
).pipe(
  Command.withDescription(
    "Serve Nest's MCP tools (list_agents, start_thread, wait_run, ...) over stdio, for a local agent.",
  ),
);

// --- workspaces --------------------------------------------------------------------------------

const json = Flag.Boolean("json").pipe(
  Flag.withDescription("Print it as JSON."),
  Flag.withDefault(false),
);

const workspaceList = Command.make(
  "ls",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const workspaces = yield* nest.workspaces.list();
      if (input.json) {
        return yield* Console.log(JSON.stringify(workspaces, null, 2));
      }
      if (workspaces.length === 0) {
        return yield* Console.error("[nest] no worktrees");
      }
      return yield* Console.log(
        workspaces
          .map((workspace) =>
            [
              workspace.id,
              workspace.kind,
              `${workspace.agent} ${workspace.thread}`,
              workspace.retain === "run" ? "for a run" : "for the thread",
              workspace.path,
            ].join("\t"),
          )
          .join("\n"),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("List the worktrees Nest made: id, kind, thread, path."));

const workspaceRemove = Command.make(
  "rm",
  {
    ids: Argument.String("id").pipe(
      Argument.withDescription("A worktree's id, as `nest workspace ls` prints it."),
      Argument.variadic({ min: 1 }),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Remove a worktree in use, or with uncommitted changes."),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      for (const id of input.ids) {
        yield* nest.workspaces.remove(id, { force: input.force });
        yield* Console.error(`[nest] removed ${id}`);
      }
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Remove worktrees, and what Nest kept of them."));

const workspaceCommand = Command.make("workspace").pipe(
  Command.withDescription("List and remove the worktrees threads work in."),
  Command.withSubcommands([workspaceList, workspaceRemove]),
);

// --- threads -----------------------------------------------------------------------------------

const threadArgument = Argument.String("thread").pipe(
  Argument.withDescription("The thread's id, as `nest thread ls` prints it."),
);

const firstLine = (value: string, length = 100) => {
  const line = value.split("\n").find((part) => part.trim() !== "") ?? "";
  return line.length <= length ? line : `${line.slice(0, length - 1)}…`;
};

const threadList = Command.make(
  "ls",
  {
    agent: Flag.String("agent").pipe(Flag.withDescription("Only this agent's."), Flag.optional),
    project: Flag.String("project").pipe(
      Flag.withDescription("Only this project's."),
      Flag.optional,
    ),
    archived: Flag.Boolean("archived").pipe(
      Flag.withDescription("Include archived threads."),
      Flag.withDefault(false),
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const threads = yield* nest.threads.list({
        ...(Option.isSome(input.agent) ? { agent: input.agent.value } : {}),
        ...(Option.isSome(input.project) ? { project: input.project.value } : {}),
        archived: input.archived,
      });
      if (input.json) {
        return yield* Console.log(JSON.stringify(threads, null, 2));
      }
      if (threads.length === 0) {
        return yield* Console.error("[nest] no threads");
      }
      const rows = threads.map((thread) =>
        [
          thread.id,
          `${thread.agent}${thread.key === undefined ? "" : ` ${thread.key}`}`,
          `${thread.status}${thread.archived ? " (archived)" : ""}`,
          `${thread.runs} run${thread.runs === 1 ? "" : "s"}`,
          thread.updatedAt,
          thread.title,
        ].join("\t"),
      );
      return yield* Console.log(rows.join("\n"));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription("List threads, most recently changed first: id, agent, status, title."),
);

const describeRun = (run: Store.Run, requests: ReadonlyArray<Store.Request>): Array<string> => {
  const head = [
    run.id,
    run.state,
    run.model ?? "",
    run.createdAt,
    run.ref === undefined ? "" : `at ${run.ref}`,
    run.pausedUntil === undefined ? "" : `until ${run.pausedUntil}`,
    run.supersededBy === undefined ? "" : `superseded by ${run.supersededBy}`,
    run.state === "failed" ? (storedErrorMessage(run.error).split("\n")[0] ?? "") : "",
  ]
    .filter((part) => part !== "")
    .join("  ");
  const answer =
    run.output !== undefined ? JSON.stringify(run.output) : run.text === undefined ? "" : run.text;
  const said = "text" in run.input ? run.input.text : run.input.kind;
  const asks = Schema.is(Schema.Struct({ title: Schema.String }));
  return [
    head,
    `  > ${firstLine(said)}`,
    ...(answer === "" ? [] : [`  < ${firstLine(answer, 200)}`]),
    ...requests.flatMap((request) =>
      request.run === run.id
        ? [`  ? ${request.id}: ${asks(request.payload) ? request.payload.title : request.kind}`]
        : [],
    ),
    ...run.problems.map(({ problem }) => `  ! ${firstLine(problem, 200)}`),
  ];
};

const threadShow = Command.make(
  "show",
  { thread: threadArgument, json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const found = yield* nest.threads.read(input.thread);
      if (Option.isNone(found)) {
        return yield* new ThreadError({ thread: input.thread, reason: "not_found" });
      }
      const detail = found.value;
      if (input.json) {
        return yield* Console.log(JSON.stringify(detail, null, 2));
      }
      const { thread } = detail;
      const requests = yield* nest.requests.list({ thread: thread.id });
      yield* Console.log(
        `${thread.id} ${thread.agent}${thread.key === undefined ? "" : ` ${thread.key}`}: ${thread.title}\n${thread.status}${thread.archived ? ", archived" : ""}, ${thread.runs} run${thread.runs === 1 ? "" : "s"}, created ${thread.createdAt}${thread.workspace === undefined ? "" : `, worktree ${thread.workspace.id}`}`,
      );
      return yield* Console.log(
        detail.runs.map((run) => describeRun(run, requests).join("\n")).join("\n"),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Show a thread: its runs, each message and its answer."));

const threadArchive = Command.make(
  "archive",
  { thread: threadArgument, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      yield* (yield* Nest.Nest).threads.archive(input.thread, { actor: CLI });
      yield* Console.error(`[nest] archived ${input.thread}`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Archive a thread: `thread ls` leaves it out."));

const threadUnarchive = Command.make(
  "unarchive",
  { thread: threadArgument, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      yield* (yield* Nest.Nest).threads.unarchive(input.thread, { actor: CLI });
      yield* Console.error(`[nest] unarchived ${input.thread}`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Bring an archived thread back."));

const threadRemove = Command.make(
  "rm",
  {
    thread: threadArgument,
    force: Flag.Boolean("force").pipe(
      Flag.withDescription(
        "Cancel its unfinished runs, and remove its worktree even with uncommitted changes.",
      ),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      yield* (yield* Nest.Nest).threads.remove(input.thread, { force: input.force, actor: CLI });
      yield* Console.error(`[nest] removed ${input.thread}`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Delete a thread: its key is free again, and its worktree goes."));

const threadCommand = Command.make("thread").pipe(
  Command.withDescription("List, show, archive and delete threads."),
  Command.withSubcommands([threadList, threadShow, threadArchive, threadUnarchive, threadRemove]),
);

// --- runs of any process -------------------------------------------------------------------------

/** Who the CLI's commands act as. */
const CLI: Events.Actor = { kind: "user", id: "cli" };

const runArgument = Argument.String("run").pipe(Argument.withDescription("The run's id."));

const findRun = (id: string) =>
  Effect.gen(function* () {
    const found = yield* (yield* Nest.Nest).run(id);
    if (Option.isNone(found)) {
      return yield* new UnknownRun({ run: id });
    }
    return found.value;
  });

const cancelCommand = Command.make(
  "cancel",
  {
    run: runArgument,
    reason: Flag.String("reason").pipe(
      Flag.withDescription("Why, as the run keeps it."),
      Flag.optional,
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const run = yield* findRun(input.run);
      yield* run.cancel({
        actor: CLI,
        ...(Option.isSome(input.reason) ? { reason: input.reason.value } : {}),
      });
      const info = yield* run.status;
      yield* Console.error(`[nest] ${run.id}: ${info.state}`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "Cancel a run, whichever process runs it (through the store), and wait for it to end.",
  ),
);

const OUTCOMES = { allow: "allow_once", "allow-always": "allow_always", reject: "reject" } as const;

const answerCommand = Command.make(
  "answer",
  {
    request: Argument.String("request").pipe(
      Argument.withDescription("The request's id, as `nest thread show` prints it."),
    ),
    outcome: Argument.Literals("outcome", ["allow", "allow-always", "reject"]),
    reason: Flag.String("reason").pipe(Flag.withDescription("Told to the agent."), Flag.optional),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      yield* (yield* Nest.Nest).requests.answer(
        input.request,
        {
          outcome: OUTCOMES[input.outcome],
          ...(Option.isSome(input.reason) ? { reason: input.reason.value } : {}),
        },
        { actor: CLI },
      );
      yield* Console.error(`[nest] ${input.request}: ${OUTCOMES[input.outcome]}`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Answer a permission request a run waits on, in any process."));

const steerCommand = Command.make(
  "steer",
  {
    run: runArgument,
    message: Argument.String("message").pipe(
      Argument.withDescription("The message; several words are joined with spaces."),
      Argument.variadic({ min: 1 }),
    ),
    attach,
    idempotencyKey: Flag.String("idempotency-key").pipe(
      Flag.withDescription(
        "A name for this message, one per run: given again, it is not sent again, and says what came of it.",
      ),
      Flag.optional,
    ),
    nowOnly: Flag.Boolean("now-only").pipe(
      Flag.withDescription(
        "Drop the message when no turn takes it, and fail, instead of queueing it.",
      ),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const run = yield* findRun(input.run);
      const outcome = yield* run.steer(input.message.join(" "), {
        actor: CLI,
        ...(input.attach.length > 0 ? { attachments: input.attach.map(attachmentOf) } : {}),
        ...(Option.isSome(input.idempotencyKey)
          ? { idempotencyKey: input.idempotencyKey.value }
          : {}),
        ...(input.nowOnly ? { queue: false } : {}),
      });
      if (
        outcome.outcome === "uncertain" ||
        outcome.outcome === "cancelled" ||
        outcome.outcome === "not_taken"
      ) {
        // It did not reach the turn, or no one knows: an exit code other than 0, with why.
        return yield* new SteerError({
          steer: outcome.steer,
          run: run.id,
          reason: outcome.outcome,
        });
      }
      return yield* Console.error(
        outcome.outcome === "accepted"
          ? `[nest] ${run.id}: steered`
          : `[nest] ${run.id}: queued as run ${outcome.run.id}`,
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "Add a message to a run's turn, or queue it as the thread's next message when the turn cannot take it.",
  ),
);

const exportCommand = Command.make(
  "export",
  {
    thread: Flag.String("thread").pipe(
      Flag.withDescription("A thread's events, its own and its runs'."),
      Flag.optional,
    ),
    run: Flag.String("run").pipe(Flag.withDescription("A run's events."), Flag.optional),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      if (Option.isSome(input.thread) === Option.isSome(input.run)) {
        return yield* new BadExport();
      }
      const events = yield* nest.export(
        Option.isSome(input.thread)
          ? { thread: input.thread.value }
          : { run: Option.getOrElse(input.run, () => "") },
      );
      return yield* Console.log(events.map((event) => JSON.stringify(event)).join("\n"));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Print a thread's or a run's events as JSON lines, oldest first."));

// --- schedules ---------------------------------------------------------------------------------

const whenOf = (schedule: Store.Schedule): string =>
  schedule.cron !== undefined
    ? `cron ${schedule.cron} (${schedule.timezone ?? "UTC"})`
    : schedule.every === undefined
      ? `at ${new Date(schedule.runAt ?? 0).toISOString()}`
      : `every ${Duration.format(Duration.millis(schedule.every))}`;

const stoppedOf = ({ stopped }: Store.Schedule): string =>
  stopped === undefined
    ? "disabled"
    : `${stopped.reason}${stopped.detail === undefined ? "" : `: ${stopped.detail}`}`;

const lastOf = ({ lastOutcome, consecutiveFailures = 0 }: Store.Schedule): string =>
  lastOutcome === undefined
    ? "not run yet"
    : `last ${lastOutcome.state} ${lastOutcome.at}${consecutiveFailures > 1 ? ` (${consecutiveFailures} failures in a row)` : ""}`;

const describeSchedule = (schedule: Store.Schedule): string =>
  [
    schedule.id,
    `${schedule.agent}${schedule.thread === undefined ? "" : ` ${schedule.thread}`}${schedule.threadKey === undefined ? "" : ` key ${schedule.threadKey}`}`,
    whenOf(schedule),
    schedule.enabled && schedule.nextRunAt !== undefined
      ? `next ${new Date(schedule.nextRunAt).toISOString()}`
      : stoppedOf(schedule),
    lastOf(schedule),
    schedule.name ?? firstLine(schedule.message),
  ].join("\t");

const describeExecution = (execution: Store.ScheduleExecution): string =>
  [
    execution.id,
    new Date(execution.scheduledFor).toISOString(),
    execution.trigger,
    `${execution.state}${execution.reason === undefined ? "" : ` (${execution.reason})`}`,
    execution.runs.join(" ") || "-",
    firstLine(execution.error ?? ""),
  ].join("\t");

/** Prints what a schedule command made or changed: as JSON, or on a line. */
const printSchedule = (schedule: Store.Schedule, asJson: boolean) =>
  Console.log(asJson ? JSON.stringify(schedule, null, 2) : describeSchedule(schedule));

const scheduleList = Command.make(
  "ls",
  {
    project: Flag.String("project").pipe(
      Flag.withDescription("Only this project's."),
      Flag.optional,
    ),
    thread: Flag.String("thread").pipe(Flag.withDescription("Only this thread's."), Flag.optional),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const schedules = yield* nest.schedules.list({
        ...(Option.isSome(input.project) ? { project: input.project.value } : {}),
        ...(Option.isSome(input.thread) ? { thread: input.thread.value } : {}),
      });
      if (input.json) {
        return yield* Console.log(JSON.stringify(schedules, null, 2));
      }
      if (schedules.length === 0) {
        return yield* Console.error("[nest] no schedules");
      }
      return yield* Console.log(schedules.map(describeSchedule).join("\n"));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "List the schedules: id, agent and thread, when, next, how it last went, name or message.",
  ),
);

class BadSchedule extends Schema.TaggedError<BadSchedule>()("BadSchedule", {
  problem: Schema.String,
}) {
  override get message(): string {
    return this.problem;
  }
}

const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);
const optionalInt = (name: string, description: string) =>
  Flag.Int(name).pipe(Flag.withDescription(description), Flag.optional);

/** The settings `schedule add` and `schedule update` take. */
const scheduleFlags = {
  name: optional("name", "What to call it; the title of the threads it starts."),
  at: optional("at", "Once, at this ISO time."),
  every: optional("every", 'Every so long: "30 minutes", "1 hour", "1 day". At least a second.'),
  cron: optional(
    "cron",
    'By a cron expression: "0 3 * * *" is 03:00 each day, on the clock of --timezone.',
  ),
  timezone: optional(
    "timezone",
    "The IANA time zone of --cron, such as Asia/Almaty. Default: this machine's.",
  ),
  context: Flag.Literals("context", ["current", "persistent", "fresh"]).pipe(
    Flag.withDescription(
      "The thread of its runs: current (--thread), persistent (one of its own, or --key's), fresh (a new one each time, the default).",
    ),
    Flag.optional,
  ),
  thread: optional("thread", "On this thread, by its id."),
  key: optional("key", "On the agent's thread of this key."),
  until: optional("until", "It does not fire after this ISO time."),
  maxExecutions: optionalInt("max-executions", "It fires this many times at most."),
  overlap: Flag.Literals("overlap", ["skip", "queue", "allow"]).pipe(
    Flag.withDescription(
      "What a time that comes while an execution has not ended does. Default: allow.",
    ),
    Flag.optional,
  ),
  misfire: Flag.Literals("misfire", ["skip", "once", "catch-up"]).pipe(
    Flag.withDescription("What the times missed while no worker ran come to. Default: once."),
    Flag.optional,
  ),
  retries: optionalInt("retries", "How many more runs an execution gets while its run fails."),
  retryDelay: optional(
    "retry-delay",
    'The pause before the first retry, which then doubles. Default: "1 minute".',
  ),
  suspendAfter: optionalInt("suspend-after", "Stops it once this many executions in a row failed."),
  notify: optional("notify", "The thread, by its id, told how its executions end."),
  notifyOn: Flag.Literals("notify-on", ["always", "failure", "never"]).pipe(
    Flag.withDescription("Which ends --notify is told. Default: always."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("A model its runs are on, as harness/model; repeat for a failover list."),
    Flag.atLeast(0),
  ),
  effort: optional("effort", "The model's effort, one the catalog lists for it."),
  instructions: optional("instructions", "Instructions for its runs, after the agent's own."),
  workspace: optional(
    "workspace",
    "Where its runs work: current (the root), worktree (a worktree of the thread's own), or a directory.",
  ),
  ref: optional("ref", "The commit, branch or tag its runs' worktree is put at."),
  timeout: optional("timeout", 'How long each run may take in all: "1 hour".'),
  ...accessFlags,
};

/** A flag as an option of that name, when it was given. */
const given = <K extends string, A>(name: K, flag: Option.Option<A>) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one key, whose name `K` is; a computed key's type is any string.
  (Option.isSome(flag) ? { [name]: flag.value } : {}) as { readonly [P in K]?: A };

/** The flags as `Schedules` takes them, with only what was given. */
const settingsOfFlags = Effect.fnUntraced(function* (input: {
  readonly [K in keyof typeof scheduleFlags]: (typeof scheduleFlags)[K] extends Flag.Flag<infer A>
    ? A
    : never;
}) {
  const path = yield* Path.Path;
  if (Option.isSome(input.retryDelay) && Option.isNone(input.retries)) {
    return yield* new BadSchedule({ problem: "--retry-delay goes with --retries." });
  }
  if (Option.isSome(input.notifyOn) && Option.isNone(input.notify)) {
    return yield* new BadSchedule({ problem: "--notify-on goes with --notify." });
  }
  const effort = Option.getOrUndefined(input.effort);
  return {
    ...given("name", input.name),
    ...given("at", input.at),
    ...given("every", input.every),
    ...given("cron", input.cron),
    ...given("timezone", input.timezone),
    ...given("context", input.context),
    ...given("thread", input.thread),
    ...given("key", input.key),
    ...given("until", input.until),
    ...given("maxExecutions", input.maxExecutions),
    ...given("overlap", input.overlap),
    ...given("misfire", input.misfire),
    ...given("suspendAfter", input.suspendAfter),
    ...given("instructions", input.instructions),
    ...given("ref", input.ref),
    ...given("timeout", input.timeout),
    ...(Option.isSome(input.retries)
      ? {
          retry: {
            max: input.retries.value,
            ...given("delay", input.retryDelay),
          },
        }
      : {}),
    ...(Option.isSome(input.notify)
      ? { notify: { thread: input.notify.value, ...given("on", input.notifyOn) } }
      : {}),
    ...(input.model.length > 1
      ? {
          models: input.model.map((model) => (effort === undefined ? model : { model, effort })),
        }
      : {
          ...(input.model[0] === undefined ? {} : { model: input.model[0] }),
          ...(effort === undefined ? {} : { options: { effort } }),
        }),
    ...(Option.isSome(input.workspace)
      ? { workspace: workspaceOf(input.workspace.value, path.resolve(input.workspace.value)) }
      : {}),
    ...accessOfFlags(input),
  };
});

const scheduleAdd = Command.make(
  "add",
  {
    message: Argument.String("message").pipe(
      Argument.withDescription(
        "[agent] message: the message, its words joined with spaces; a first word that names one of the project's agents (and is not the whole message) is that agent. Default: Nest's own agent.",
      ),
      Argument.variadic({ min: 1 }),
    ),
    agent: optional("agent", "The agent, by name. Default: the first word, or Nest's own."),
    project: optional("project", "The project, for a schedule with no thread."),
    ...scheduleFlags,
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      if ([input.at, input.every, input.cron].filter(Option.isSome).length !== 1) {
        return yield* new BadSchedule({ problem: "Give --at, --every or --cron, one of them." });
      }
      const nest = yield* Nest.Nest;
      const [agent, words] = agentAndWords(nest, input.agent, input.message);
      const schedule = yield* nest.schedules.create(
        Schedules.fromPlain({
          ...(yield* settingsOfFlags(input)),
          agent,
          message: words.join(" "),
          ...(Option.isSome(input.project) ? { project: input.project.value } : {}),
        }),
      );
      return yield* printSchedule(schedule, input.json);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "Schedule a message to an agent, once (--at) or repeating (--every, --cron). The store's worker (nest serve) fires it.",
  ),
);

/** What `--clear` takes away, by the flag that sets it. */
const CLEARS = {
  name: "name",
  timezone: "timezone",
  until: "until",
  "max-executions": "maxExecutions",
  overlap: "overlap",
  misfire: "misfire",
  retries: "retry",
  "suspend-after": "suspendAfter",
  notify: "notify",
  effort: "options",
  instructions: "instructions",
  workspace: "workspace",
  ref: "ref",
  timeout: "timeout",
  access: "access",
  permissions: "permissions",
} as const;

const scheduleId = Argument.String("id").pipe(
  Argument.withDescription("A schedule's id, as `nest schedule ls` prints it."),
);

const scheduleUpdate = Command.make(
  "update",
  {
    id: scheduleId,
    message: optional("message", "The message, instead of the one it has."),
    clear: Flag.Literals("clear", [
      "model",
      "name",
      "timezone",
      "until",
      "max-executions",
      "overlap",
      "misfire",
      "retries",
      "suspend-after",
      "notify",
      "effort",
      "instructions",
      "workspace",
      "ref",
      "timeout",
      "access",
      "permissions",
    ]).pipe(
      Flag.withDescription("Takes a setting away, by its flag's name; repeat for more."),
      Flag.atLeast(0),
    ),
    ...scheduleFlags,
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const cleared = Object.fromEntries(
        input.clear.flatMap((name) =>
          name === "model"
            ? [
                ["model", null],
                ["models", null],
              ]
            : [[CLEARS[name], null]],
        ),
      );
      const schedule = yield* nest.schedules.update(
        input.id,
        Schedules.fromPlain({
          ...cleared,
          ...(yield* settingsOfFlags(input)),
          ...(Option.isSome(input.message) ? { message: input.message.value } : {}),
        }),
      );
      return yield* printSchedule(schedule, input.json);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "Change a schedule: each flag given replaces that setting, and --clear takes one away.",
  ),
);

/** A command that does one thing to a schedule, and prints it. */
const scheduleChange = (name: "pause" | "resume", description: string) =>
  Command.make(
    name,
    { id: scheduleId, json, root },
    Effect.fnUntraced(function* (input) {
      const program = Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        return yield* printSchedule(yield* nest.schedules[name](input.id), input.json);
      });
      return yield* withNest(input.root, program);
    }),
  ).pipe(Command.withDescription(description));

const schedulePause = scheduleChange(
  "pause",
  "Stop a schedule until it is resumed; a run of it under way goes on.",
);
const scheduleResume = scheduleChange(
  "resume",
  "Start a schedule that stopped again: paused, suspended after failures, or ended.",
);

const scheduleTrigger = Command.make(
  "trigger",
  { id: scheduleId, json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const execution = yield* nest.schedules.trigger(input.id);
      return yield* Console.log(
        input.json ? JSON.stringify(execution, null, 2) : describeExecution(execution),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "Run a schedule once now, beside its own times. The store's worker (nest serve) starts it.",
  ),
);

const scheduleHistory = Command.make(
  "history",
  {
    id: scheduleId,
    limit: optionalInt("limit", "How many, the latest first. Default: 50."),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const executions = yield* nest.schedules.history(input.id, {
        limit: Option.getOrUndefined(input.limit),
      });
      if (input.json) {
        return yield* Console.log(JSON.stringify(executions, null, 2));
      }
      return executions.length === 0
        ? yield* Console.error("[nest] no executions")
        : yield* Console.log(executions.map(describeExecution).join("\n"));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "List a schedule's executions, the latest first: when due, how it ended, its runs.",
  ),
);

const scheduleRemove = Command.make(
  "rm",
  {
    ids: Argument.String("id").pipe(
      Argument.withDescription("A schedule's id, as `nest schedule ls` prints it."),
      Argument.variadic({ min: 1 }),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      for (const id of input.ids) {
        yield* nest.schedules.remove(id);
        yield* Console.error(`[nest] removed ${id}`);
      }
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Delete schedules."));

const scheduleCommand = Command.make("schedule").pipe(
  Command.withDescription("List, add, change, run and remove schedules."),
  Command.withSubcommands([
    scheduleList,
    scheduleAdd,
    scheduleUpdate,
    schedulePause,
    scheduleResume,
    scheduleTrigger,
    scheduleHistory,
    scheduleRemove,
  ]),
);

// --- signals -----------------------------------------------------------------------------------

const signalCommand = Command.make(
  "signal",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription("The signal's name, as the jobs and follows that wait for it use."),
    ),
    payload: Argument.String("payload").pipe(
      Argument.withDescription("What it carries, as JSON."),
      Argument.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("The project whose jobs and threads hear it. Default: this one."),
      Flag.optional,
    ),
    id: Flag.String("id").pipe(
      Flag.withDescription("Your name for this one: sent again with it, it is the same signal."),
      Flag.optional,
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const payload = Option.isNone(input.payload)
        ? undefined
        : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
            input.payload.value,
          );
      const sent = yield* nest.signal(input.name, {
        ...(payload === undefined ? {} : { payload }),
        project: Option.getOrUndefined(input.project),
        id: Option.getOrUndefined(input.id),
      });
      return yield* input.json
        ? Console.log(JSON.stringify(sent, null, 2))
        : Console.error(`[nest] sent ${sent.name} (${sent.id})`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "Say that something happened outside Nest: jobs that wait for it go on, threads that follow it are told.",
  ),
);

// --- the catalog -------------------------------------------------------------------------------

/** A catalog entry in a few lines, for a person: availability, models, efforts, access. */
export const describeEntry = (entry: Catalog.Entry): Array<string> => {
  const head = [
    `${entry.name} (${entry.label}${entry.version === undefined ? "" : ` ${entry.version}`})`,
    entry.available ? "available" : `unavailable: ${entry.unavailable?.message ?? ""}`,
  ].join("  ");
  if (!entry.available) {
    return [head];
  }
  const models = entry.models.map((model) => {
    const effort = model.options.find((option) => option.id === "effort");
    const marks = [
      model.hidden === true ? "hidden" : undefined,
      model.id === entry.defaultModel ? "default" : undefined,
      effort === undefined
        ? undefined
        : `effort ${effort.values.map((value) => value.id).join("|")}${effort.default === undefined ? "" : ` (${effort.default})`}`,
    ].filter((mark) => mark !== undefined);
    return `  ${entry.name}/${model.id}${model.label === model.id ? "" : `  ${model.label}`}${marks.length === 0 ? "" : `  [${marks.join("; ")}]`}`;
  });
  const holds = (level: string, shell: boolean) =>
    entry.access.find(
      (row) =>
        row.level === level &&
        row.permissions === "auto" &&
        row.network === (level === "full") &&
        row.shell === shell,
    )?.held === true;
  const access = [
    ["none", false],
    ["read", false],
    ["read", true],
    ["workspace", true],
    ["full", true],
  ] as const;
  return [
    head,
    `  auth ${entry.auth}${entry.account?.email === undefined ? "" : ` as ${entry.account.email}`}; default model ${entry.defaultModel === undefined ? `its own (${entry.name})` : Catalog.defaultRef(entry)}`,
    ...(models.length === 0
      ? ["  (it lists no models: any model it takes is passed to it)"]
      : models),
    `  holds: ${access
      .map(
        ([level, shell]) =>
          `${level}${level === "none" ? "" : shell ? "" : " (no shell)"} ${holds(level, shell) ? "yes" : "no"}`,
      )
      .join(", ")}`,
  ];
};

/** A saved model on a line: `claude/claude-opus-5-5, effort high`. */
const describeModel = ({ model, options }: Lineups.DefaultModel): string =>
  options?.effort === undefined ? model : `${model}, effort ${options.effort}`;

const catalogCommand = Command.make(
  "catalog",
  {
    refresh: Flag.Boolean("refresh").pipe(
      Flag.withDescription("Ask every harness again."),
      Flag.withDefault(false),
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const entries = yield* nest.catalog({ refresh: input.refresh });
      if (input.json) {
        return yield* Console.log(JSON.stringify(entries, null, 2));
      }
      const saved = yield* nest.defaultModel.get;
      return yield* Console.log(
        [
          ...entries.flatMap(describeEntry),
          ...(Option.isSome(saved) ? [`saved default: ${describeModel(saved.value)}`] : []),
        ].join("\n"),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription(
    "List the harnesses: installed and signed in or why not, their models with efforts, the access they hold.",
  ),
);

// --- the providers -----------------------------------------------------------------------------

/** A provider on a line: `claude-work (Claude Code)  home ~/.claude-work, env TOKEN`. */
const describeProvider = (provider: ProviderRecord.Provider): string => {
  const settings = [
    provider.command === undefined ? undefined : `command ${provider.command}`,
    provider.args === undefined ? undefined : `args ${provider.args.join(" ")}`,
    provider.home === undefined ? undefined : `home ${provider.home}`,
    provider.accountHome === undefined ? undefined : `account home ${provider.accountHome}`,
    provider.signInMethod === undefined ? undefined : `signs in by ${provider.signInMethod}`,
    // Their names alone: a value may be one that was not marked secret.
    Object.keys(provider.env).length === 0
      ? undefined
      : `env ${Object.keys(provider.env).join(", ")}`,
    provider.color === undefined ? undefined : `color ${provider.color}`,
    provider.modelOrder === undefined ? undefined : `models ${provider.modelOrder.join(", ")}`,
    provider.enabled ? undefined : "off",
    provider.problem,
  ].filter((setting) => setting !== undefined);
  return `${provider.id} (${provider.label})${settings.length === 0 ? "" : `  ${settings.join("; ")}`}`;
};

/** `NAME=value` flags as a record; a name alone, or with an empty name, is refused. */
const pairsOf = (flag: string, given: ReadonlyArray<string>) =>
  Effect.forEach(given, (pair) => {
    const at = pair.indexOf("=");
    return at <= 0
      ? report(
          Effect.fail(
            new ServeOptionsError({ issue: `--${flag} takes NAME=value, not "${pair}".` }),
          ),
        )
      : Effect.succeed([pair.slice(0, at), pair.slice(at + 1)] as const);
  });

const providerFlags = {
  label: optional("label", "What it is called."),
  command: optional("command", "The program it runs, by name or path."),
  arg: Flag.String("arg").pipe(
    Flag.withDescription("An argument of the program (--arg=--chrome); repeat for more."),
    Flag.atLeast(0),
  ),
  home: optional("home", "A home of its own, which keeps its account apart (~/.claude-work)."),
  accountHome: optional(
    "account-home",
    "Codex: a new folder for this account's sign-in alone, which shares all else with its home.",
  ),
  signInMethod: optional(
    "sign-in-method",
    "Antigravity: google, or on a key among its variables, gemini-api-key or agent-platform.",
  ),
  color: optional("color", "Its accent, to tell it by: #d97757."),
  modelOrder: Flag.String("model-order").pipe(
    Flag.withDescription("A model to list first, by its own name; repeat for the next ones."),
    Flag.atLeast(0),
  ),
  env: Flag.String("env").pipe(
    Flag.withDescription("A variable it runs with, NAME=value; repeat for more."),
    Flag.atLeast(0),
  ),
  secret: Flag.String("secret").pipe(
    Flag.withDescription(
      "A variable that is secret, NAME=env:VARIABLE of Nest's own environment, or a reference of the project's `secrets`. The value is not kept.",
    ),
    Flag.atLeast(0),
  ),
  unset: Flag.String("unset").pipe(
    Flag.withDescription("A variable, or a setting (command, home, ...), to take away."),
    Flag.atLeast(0),
  ),
};

const SETTINGS = new Set([
  "label",
  "command",
  "args",
  "home",
  "accountHome",
  "signInMethod",
  "color",
  "modelOrder",
  "hiddenModels",
  "customModels",
]);

const changesOf = Effect.fnUntraced(function* (input: {
  readonly label: Option.Option<string>;
  readonly command: Option.Option<string>;
  readonly arg: ReadonlyArray<string>;
  readonly home: Option.Option<string>;
  readonly accountHome: Option.Option<string>;
  readonly signInMethod: Option.Option<string>;
  readonly color: Option.Option<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly env: ReadonlyArray<string>;
  readonly secret: ReadonlyArray<string>;
  readonly unset: ReadonlyArray<string>;
}) {
  const env: Record<string, ProviderRecord.EnvInput | null> = {};
  for (const [name, value] of yield* pairsOf("env", input.env)) {
    env[name] = value;
  }
  for (const [name, reference] of yield* pairsOf("secret", input.secret)) {
    env[name] = { secret: reference };
  }
  for (const name of input.unset.filter((each) => !SETTINGS.has(each))) {
    env[name] = null;
  }
  const changes: ProviderRecord.Changes = {
    ...Object.fromEntries(
      input.unset.filter((each) => SETTINGS.has(each)).map((name) => [name, null]),
    ),
    ...(Option.isSome(input.label) ? { label: input.label.value } : {}),
    ...(Option.isSome(input.command) ? { command: input.command.value } : {}),
    ...(input.arg.length > 0 ? { args: input.arg } : {}),
    ...(Option.isSome(input.home) ? { home: input.home.value } : {}),
    ...(Option.isSome(input.accountHome) ? { accountHome: input.accountHome.value } : {}),
    ...(Option.isSome(input.signInMethod) ? { signInMethod: input.signInMethod.value } : {}),
    ...(Option.isSome(input.color) ? { color: input.color.value } : {}),
    ...(input.modelOrder.length > 0 ? { modelOrder: input.modelOrder } : {}),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  };
  return changes;
});

const providerId = Argument.String("name").pipe(
  Argument.withDescription("The provider's name: what models name before the `/`."),
);

const providerList = Command.make(
  "list",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const providers = yield* nest.providers.list;
      yield* Console.log(
        input.json
          ? JSON.stringify(providers, null, 2)
          : providers.map(describeProvider).join("\n"),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Print the providers and how each is set up."));

const providerAdd = Command.make(
  "add",
  {
    name: providerId,
    kind: Flag.String("kind").pipe(
      Flag.withDescription(
        "What it is: claude, codex, antigravity, pi, or acp (any agent that speaks ACP).",
      ),
    ),
    ...providerFlags,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const changes = yield* changesOf(input);
      const added = yield* nest.providers.add(input.name, { ...changes, kind: input.kind });
      yield* Console.log(describeProvider(added));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Add a provider: another account, or another agent."));

const providerSet = Command.make(
  "set",
  { name: providerId, ...providerFlags, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const changes = yield* changesOf(input);
      yield* Console.log(describeProvider(yield* nest.providers.update(input.name, changes)));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Change how a provider is set up."));

const providerAgents = Command.make(
  "agents",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const agents = yield* nest.providers.registry;
      yield* Console.log(
        input.json
          ? JSON.stringify(agents, null, 2)
          : agents
              .map(({ id, name, version, by }) =>
                [`${id} (${name})`, version, by === undefined ? "not for this machine" : `by ${by}`]
                  .filter((part) => part !== undefined)
                  .join("  "),
              )
              .join("\n"),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Print the agents there are to add, from the registry of them."));

const providerAddAgent = Command.make(
  "add-agent",
  {
    agent: Argument.String("agent").pipe(
      Argument.withDescription("Its id in the registry: `nest provider agents` prints them."),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* Console.log(describeProvider(yield* nest.providers.addFromRegistry(input.agent)));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Add an agent of the registry."));

/** A command that does one thing to a provider by its name. */
const providerAct = <E>(
  name: string,
  description: string,
  act: (nest: Nest.Nest["Service"], id: string) => Effect.Effect<string, E>,
) =>
  Command.make(
    name,
    { name: providerId, root },
    Effect.fnUntraced(function* (input) {
      const program = Effect.gen(function* () {
        yield* Console.log(yield* act(yield* Nest.Nest, input.name));
      });
      return yield* withNest(input.root, program);
    }),
  ).pipe(Command.withDescription(description));

const providerOrder = Command.make(
  "order",
  {
    names: Argument.String("name").pipe(
      Argument.withDescription("Their names, first to last; those left out come after."),
      Argument.variadic({ min: 1 }),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* nest.providers.reorder(input.names);
      yield* Console.log((yield* nest.harnesses.names).join("\n"));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Put the providers in order."));

const providerCommand = Command.make("provider").pipe(
  Command.withDescription("The providers: the harnesses runs go to, more accounts of one, agents."),
  Command.withSubcommands([
    providerList,
    providerAdd,
    providerSet,
    providerAct("enable", "Switch a provider on.", (nest, id) =>
      Effect.map(nest.providers.enable(id), describeProvider),
    ),
    providerAct("disable", "Switch a provider off: nothing runs on it.", (nest, id) =>
      Effect.map(nest.providers.disable(id), describeProvider),
    ),
    providerAct("remove", "Remove one that was added, or what was set of another.", (nest, id) =>
      Effect.as(nest.providers.remove(id), `removed ${id}`),
    ),
    providerAct("check", "Ask a provider what it is and can run.", (nest, id) =>
      Effect.gen(function* () {
        const entry = yield* nest.providers.check(id);
        if (Option.isSome(entry)) {
          return describeEntry(entry.value).join("\n");
        }
        const provider = (yield* nest.providers.list).find((each) => each.id === id);
        return provider === undefined ? id : describeProvider(provider);
      }),
    ),
    providerAct("install", "Install a provider's program, or update it.", (nest, id) =>
      Effect.map(nest.providers.install(id), describeProvider),
    ),
    providerAgents,
    providerAddAgent,
    providerOrder,
  ]),
);

// --- the default model -------------------------------------------------------------------------

const modelGet = Command.make(
  "get",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const saved = Option.getOrUndefined(yield* nest.defaultModel.get);
      if (input.json) {
        return yield* Console.log(JSON.stringify(saved ?? null, null, 2));
      }
      return yield* saved === undefined
        ? Console.error("[nest] no default model is saved: `nest model set <harness/model>`")
        : Console.log(describeModel(saved));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Print the saved default model."));

const modelSet = Command.make(
  "set",
  {
    model: Argument.String("model").pipe(
      Argument.withDescription("The model, as harness/model (`nest catalog` lists them)."),
    ),
    effort: Flag.String("effort").pipe(
      Flag.withDescription("Its effort, one the catalog lists for it."),
      Flag.optional,
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const saved = yield* nest.defaultModel.set(
        input.model,
        Option.isSome(input.effort) ? { effort: input.effort.value } : {},
      );
      yield* Console.log(describeModel(saved));
      const { models = [] } = yield* Project.load(input.root);
      if (models.length > 0) {
        yield* Console.error("[nest] this project's config names models, which go before it");
      }
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Save the model runs go to when nothing else names one."));

const modelClear = Command.make(
  "clear",
  { root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* nest.defaultModel.clear;
      yield* Console.error("[nest] no default model is saved now");
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Forget the saved default model."));

const modelCommand = Command.make("model").pipe(
  Command.withDescription("The default model: what a run goes to when nothing else names one."),
  Command.withSubcommands([modelGet, modelSet, modelClear]),
);

// --- saved lists of models, limits and usage ---------------------------------------------------

const describeModels = (models: ReadonlyArray<Models.Entry>): string =>
  models
    .map((entry) =>
      typeof entry === "string"
        ? entry
        : `${entry.model}${entry.effort === undefined ? "" : `@${entry.effort}`}`,
    )
    .join(", ");

/** `claude/haiku@low`: a model with its effort. */
const entryOf = (text: string): Models.Entry => {
  const at = text.lastIndexOf("@");
  return at <= 0 ? text : { model: text.slice(0, at), effort: text.slice(at + 1) };
};

const modelsList = Command.make(
  "list",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const lists = yield* nest.models.list;
      if (input.json) {
        return yield* Console.log(JSON.stringify(lists, null, 2));
      }
      const saved = Object.entries(lists);
      return yield* saved.length === 0
        ? Console.error("[nest] no list is saved: `nest models set <name> <harness/model>...`")
        : Console.log(
            saved.map(([name, models]) => `${name}: ${describeModels(models)}`).join("\n"),
          );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Print the saved lists of models."));

const modelsSet = Command.make(
  "set",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription("The list's name; `default` is what runs go to otherwise."),
    ),
    models: Argument.String("model").pipe(
      Argument.withDescription(
        "Its models in the order they are tried, each harness/model or harness/model@effort.",
      ),
      Argument.variadic({ min: 1 }),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const saved = yield* nest.models.set(input.name, input.models.map(entryOf));
      yield* Console.log(`${input.name}: ${describeModels(saved)}`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Save a list of models by a name, for `models` to name."));

const modelsClear = Command.make(
  "clear",
  { name: Argument.String("name").pipe(Argument.withDescription("The list's name.")), root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* nest.models.remove(input.name);
      yield* Console.error(`[nest] no list is saved as ${input.name} now`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Forget a saved list."));

const modelsCommand = Command.make("models").pipe(
  Command.withDescription("Lists of models saved by a name, each tried in order."),
  Command.withSubcommands([modelsList, modelsSet, modelsClear]),
);

const describeLimits = ({ harness, usage }: Limits.Limits): string => {
  if (!usage.available) {
    return `${harness}: ${usage.message}`;
  }
  const windows = usage.windows.map(
    ({ id, label, usedPercent, resetsAt }) =>
      `${label ?? id} ${Math.round(usedPercent)}%${resetsAt === undefined ? "" : `, resets ${resetsAt}`}`,
  );
  return `${harness}${usage.plan === undefined ? "" : ` (${usage.plan})`}: ${windows.join("; ") || "no limits"}`;
};

const limitsCommand = Command.make(
  "limits",
  {
    clear: Flag.String("clear").pipe(
      Flag.withDescription("Try a model again now, every one of a harness (its name), or `all`."),
      Flag.optional,
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      if (Option.isSome(input.clear)) {
        const ref = input.clear.value;
        const cleared = yield* nest.cooldowns.clear(ref === "all" ? undefined : ref);
        return yield* Console.error(`[nest] ${cleared} cooldown(s) ended`);
      }
      const cooldowns = yield* nest.cooldowns.list;
      const limits = yield* nest.usage.limits({ refresh: true });
      return yield* Console.log(
        input.json
          ? JSON.stringify({ limits, cooldowns }, null, 2)
          : [
              ...limits.map(describeLimits),
              ...cooldowns.map(
                ({ ref, scope, until }) =>
                  `passed over: ${ref}${scope === "account" ? " (every model)" : ""} until ${until}`,
              ),
            ].join("\n"),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(
  Command.withDescription("How much of each plan is used, and the models passed over for a limit."),
);

const usageLine = (key: string, sum: Usage.Sum): string =>
  `${key}: ${sum.totalTokens.toLocaleString("en-US")} tokens in ${sum.runs} run(s)${
    sum.cost === undefined ? "" : `, $${sum.cost.toFixed(2)}${sum.partialCost ? " or more" : ""}`
  }`;

const usageCommand = Command.make(
  "usage",
  {
    by: Flag.Literals("by", Usage.Grouping.literals).pipe(
      Flag.withDescription("What a line is of."),
      Flag.withDefault("model"),
    ),
    since: Flag.String("since").pipe(
      Flag.withDescription('Runs since a time, or in the last while ("7 days").'),
      Flag.optional,
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const totals = yield* nest.usage.totals({
        by: input.by,
        ...(Option.isSome(input.since) ? { since: input.since.value } : {}),
      });
      return yield* Console.log(
        input.json
          ? JSON.stringify(totals, null, 2)
          : [
              ...totals.rows.map((row) => usageLine(row.key || "(no model)", row)),
              usageLine("total", totals.total),
            ].join("\n"),
      );
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("What the runs in the store used: tokens, and cost where told."));

// --- tokens ------------------------------------------------------------------------------------

class UnknownToken extends Schema.TaggedError<UnknownToken>()("UnknownToken", {
  id: Schema.String,
}) {
  override get message(): string {
    return `There is no token ${this.id}: \`nest token ls\` lists them`;
  }
}

const tokenAdd = Command.make(
  "add",
  {
    label: Argument.String("label").pipe(
      Argument.withDescription("Whose token it is, to tell it from the others: laptop, ci."),
    ),
    access: Flag.Literals("access", ["read", "use", "full"]).pipe(
      Flag.withDescription(
        "What it lets its holder do: read, use (that, and dispatch, steer and answer), or full (that, and what --manage opens).",
      ),
      Flag.withDefault("full" as const),
    ),
    machine: Flag.String("machine").pipe(
      Flag.withDescription(
        "A machine it reaches through this Nest (`nest machine ls`), or `all`; repeatable.",
      ),
      Flag.atLeast(0),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const made = yield* nest.tokens.create({
        label: input.label,
        access: input.access,
        ...(input.machine.length === 0
          ? {}
          : { machines: input.machine.includes("all") ? "all" : input.machine }),
      });
      yield* Console.log(Redacted.value(made.token));
      yield* Console.error(`[nest] ${made.id} (${made.label}): it is not shown again`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Make a client's token, and print it this once."));

const tokenList = Command.make(
  "ls",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const tokens = yield* nest.tokens.list;
      if (input.json) {
        return yield* Console.log(JSON.stringify(tokens, null, 2));
      }
      const names = new Map((yield* nest.machines.list).map(({ id, name }) => [id, name]));
      for (const token of tokens) {
        const reached =
          token.machines === undefined || token.machines.length === 0
            ? ""
            : `  machines: ${
                token.machines === "all"
                  ? "all"
                  : token.machines.map((id) => names.get(id) ?? id).join(", ")
              }`;
        yield* Console.log(
          `${token.id}  ${token.createdAt}  ${token.access ?? "full"}  ${token.label}${reached}`,
        );
      }
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("List the clients' tokens, without the tokens themselves."));

const tokenRemove = Command.make(
  "rm",
  {
    id: Argument.String("id").pipe(Argument.withDescription("The token's id (`nest token ls`).")),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const revoked = yield* nest.tokens.revoke(input.id);
      if (!revoked) {
        return yield* new UnknownToken({ id: input.id });
      }
      return yield* Console.error(`[nest] ${input.id} is revoked`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Revoke a client's token: a feed it has open ends."));

const tokenCommand = Command.make("token").pipe(
  Command.withDescription("The tokens of clients that call `nest serve`, one for each."),
  Command.withSubcommands([tokenAdd, tokenList, tokenRemove]),
);

// --- machines ----------------------------------------------------------------------------------

const machineName = Argument.String("name").pipe(
  Argument.withDescription("The machine's name, or its id (`nest machine ls`)."),
);

const describeMachine = ({ id, name, kind, settings = {} }: Machine.Machine) =>
  [name, id, kind, ...Object.values(settings)].join("  ");

class BadMachine extends Schema.TaggedError<BadMachine>()("BadMachine", {}) {
  override get message(): string {
    return "Give --ssh or --url, one of them.";
  }
}

const onProgress = (message: string) => void process.stderr.write(`[nest] ${message}\n`);

const machineAdd = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(Argument.withDescription("What to call it: box, builds.")),
    ssh: Flag.String("ssh").pipe(
      Flag.withDescription(
        "Reach it by this SSH host: `nest serve` is put there and started, if it is not.",
      ),
      Flag.optional,
    ),
    directory: Flag.String("directory").pipe(
      Flag.withDescription("With --ssh, the folder its server works in, there (default: home)."),
      Flag.optional,
    ),
    url: Flag.String("url").pipe(
      Flag.withDescription("Or where its `nest serve` answers, from this machine."),
      Flag.optional,
    ),
    secret: Flag.String("secret").pipe(
      Flag.withDescription(
        "The token its Nest takes: env:VARIABLE of Nest's own environment, or a reference of the project's `secrets`. The token is not kept.",
      ),
      Flag.optional,
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      if (Option.isSome(input.url) === Option.isSome(input.ssh)) {
        return yield* new BadMachine();
      }
      const added = yield* nest.machines.add(
        input.name,
        {
          ...(Option.isSome(input.ssh)
            ? {
                kind: "ssh",
                settings: {
                  host: input.ssh.value,
                  ...(Option.isSome(input.directory) ? { directory: input.directory.value } : {}),
                },
              }
            : { kind: "url", settings: { url: Option.getOrElse(input.url, () => "") } }),
          ...(Option.isSome(input.secret) ? { token: { secret: input.secret.value } } : {}),
        },
        { onProgress },
      );
      yield* Console.log(describeMachine(added));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Reach another machine's Nest, and keep it by a name."));

const machineList = Command.make(
  "ls",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const machines = yield* nest.machines.list;
      yield* input.json
        ? Console.log(JSON.stringify(machines, null, 2))
        : Effect.forEach(machines, (machine) => Console.log(describeMachine(machine)));
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("List the machines this Nest reaches."));

const machineStatus = Command.make(
  "status",
  { name: machineName, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const { state, detail } = yield* nest.machines.status(input.name);
      yield* Console.log(detail === undefined ? state : `${state}: ${detail}`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Ask a machine whether it is there: ready, or why not."));

const machineUpdate = Command.make(
  "update",
  {
    name: machineName,
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Though runs are at work there: they are interrupted."),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* nest.machines.update(input.name, { force: input.force, onProgress });
      yield* Console.error(`[nest] ${input.name} is up to date`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Bring a machine reached by SSH to this version of Nest."));

const machineRemove = Command.make(
  "rm",
  { name: machineName, root },
  Effect.fnUntraced(function* (input) {
    const program = Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* nest.machines.remove(input.name);
      yield* Console.error(`[nest] ${input.name} is forgotten: what runs there goes on`);
    });
    return yield* withNest(input.root, program);
  }),
).pipe(Command.withDescription("Forget a machine."));

const machineCommand = Command.make("machine").pipe(
  Command.withDescription("The other machines clients of `nest serve` reach through this one."),
  Command.withSubcommands([machineAdd, machineList, machineStatus, machineUpdate, machineRemove]),
);

export const cli = Command.make("nest").pipe(
  Command.withDescription("Runs agents on coding-agent harnesses."),
  Command.withSubcommands([
    runCommand,
    catalogCommand,
    modelCommand,
    modelsCommand,
    limitsCommand,
    usageCommand,
    providerCommand,
    serveCommand,
    tokenCommand,
    machineCommand,
    mcpCommand,
    threadCommand,
    cancelCommand,
    answerCommand,
    steerCommand,
    exportCommand,
    workspaceCommand,
    scheduleCommand,
    signalCommand,
  ]),
);
